//! Vault preferences and template settings: reading and changing them for the app and for agents,
//! and carrying them over when the vault moved. They live in settings.json, keyed by vault folder.

use super::*;

/// Preferences and template defaults are kept in settings.json by vault folder: when the vault was
/// moved or renamed (its id remembers where it was), they are copied to the new folder once. A
/// failure leaves them as they were; the person can set them again in Settings.
pub(super) fn adopt_moved_settings(root: &std::path::Path) {
    // No id, or a copy of a vault that is still at its old folder: a new vault, nothing to adopt.
    let Ok(Some(identity)) = crate::vault_id::peek(root) else {
        return;
    };
    let mut previous = crate::vault_id::migration_roots(root).unwrap_or_default();
    // Not identified at this folder yet: the folder it was last opened at isn't in the list.
    if let Some(from) = identity.moved_from {
        previous.retain(|p| p != &from);
        previous.push(from);
    }
    if previous.is_empty() {
        return;
    }
    let _ = Settings::try_update(|s| Ok(((), s.adopt_moved_vault(root, &previous))));
}

impl Context {
    pub fn vault_preferences(&self) -> Result<crate::preferences::VaultPreferences> {
        let raw = Settings::try_load()
            .map_err(|e| Error::io("settings.json", e))?
            .vault_preferences
            .get(self.vault.root())
            .cloned();
        let configured = raw.is_some();
        let mut preferences: crate::preferences::VaultPreferences = match raw {
            Some(raw) => serde_json::from_value(raw).map_err(|e| {
                Error::Invalid(format!("Repair vault preferences in Settings: {e}"))
            })?,
            None => Default::default(),
        };
        preferences.validate()?;
        preferences
            .other
            .entry("legacy_migrated".into())
            .or_insert(serde_json::Value::Bool(configured));
        Ok(preferences)
    }
}

impl Workspace {
    /// A partial update preserves both unrelated and unknown settings.
    pub fn set_vault_preferences(&self, patch: serde_json::Value) -> Result<()> {
        if self.source() != Source::App {
            return Err(Error::Denied(
                "Vault preferences are configured only in Settings".into(),
            ));
        }
        let patch = patch
            .as_object()
            .ok_or_else(|| Error::Invalid("Expected a preferences object".into()))?;
        let mut failure = None;
        Settings::update(|s| {
            match crate::preferences::VaultPreferences::patched(
                s.vault_preferences.get(self.vault.root()),
                patch,
            ) {
                Ok(value) => {
                    s.vault_preferences
                        .insert(self.vault.root().to_path_buf(), value);
                    true
                }
                Err(error) => {
                    failure = Some(error);
                    false
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        failure.map_or(Ok(()), Err)
    }

    /// Vault preferences as an agent sees them, with the revision `change_vault_preferences` takes,
    /// both from one read of settings.json. Folder colors of folders hidden from agents are left
    /// out.
    pub fn revised_vault_preferences(
        &self,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let raw = settings.vault_preferences.get(self.vault.root());
        self.revised_preferences(raw)
    }

    fn revised_preferences(
        &self,
        raw: Option<&serde_json::Value>,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        let mut preferences: crate::preferences::VaultPreferences = match raw {
            Some(raw) => serde_json::from_value(raw.clone()).map_err(|e| {
                Error::Invalid(format!("Repair vault preferences in Settings: {e}"))
            })?,
            None => Default::default(),
        };
        preferences.validate()?;
        preferences
            .other
            .entry("legacy_migrated".into())
            .or_insert(serde_json::Value::Bool(raw.is_some()));
        let mut hidden = Vec::new();
        let p = &mut preferences;
        for (key, path) in [
            ("agents_folder", &mut p.agents_folder),
            ("daily_folder", &mut p.daily_folder),
            ("daily_template", &mut p.daily_template),
            ("new_note_folder", &mut p.new_note_folder),
            ("attachment_folder", &mut p.attachment_folder),
            ("startup_note", &mut p.startup_note),
        ] {
            if !path.is_empty() && !self.agent_sees(path)? {
                path.clear();
                hidden.push(key.to_string());
            }
        }
        let mut colors = std::mem::take(&mut preferences.folder_colors);
        for folder in colors.keys().cloned().collect::<Vec<_>>() {
            if !self.agent_sees(&folder)? {
                colors.remove(&folder);
                if !hidden.iter().any(|h| h == "folder_colors") {
                    hidden.push("folder_colors".into());
                }
            }
        }
        preferences.folder_colors = colors;
        Ok(Revised {
            value: preferences,
            revision: settings_revision(raw),
            hidden,
        })
    }

    /// An agent's (or the CLI's) change to the vault preferences. Only `AGENT_PREFERENCES` may be
    /// set; `folder_colors` is merged per folder (`null` removes one). Refused without the
    /// `settings:` scope under `--may-change`, and a conflict when the preferences changed since
    /// `expected_revision` was read. Validated as in the app.
    pub fn change_vault_preferences(
        &self,
        patch: serde_json::Value,
        expected_revision: &str,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        self.check_app_write(AppScope::Settings)?;
        let patch = patch
            .as_object()
            .ok_or_else(|| Error::Invalid("Expected a preferences object".into()))?;
        if patch.is_empty() {
            return Err(Error::Invalid(
                "Name at least one preference to change".into(),
            ));
        }
        for (key, value) in patch {
            if !crate::preferences::AGENT_PREFERENCES.contains(&key.as_str()) {
                return Err(Error::Invalid(format!(
                    "`{key}` can't be changed by an agent; the person sets it in Settings. Agents may change: {}",
                    crate::preferences::AGENT_PREFERENCES.join(", ")
                )));
            }
            if key == "folder_colors" {
                let colors = value.as_object().ok_or_else(|| {
                    Error::Invalid(
                        "folder_colors maps folders to a color preset, or to null to remove one"
                            .into(),
                    )
                })?;
                for (folder, color) in colors {
                    if !(color.is_null() || color.is_string()) {
                        return Err(Error::Invalid(format!(
                            "Use a color preset or null for {folder}"
                        )));
                    }
                    self.check_agent_sees(folder)?;
                }
            } else if value.as_str() == Some("")
                && crate::preferences::DESTINATION_PREFERENCES.contains(&key.as_str())
            {
                self.check_destination(key, "")?;
            } else if let Some(path) = value.as_str()
                && crate::preferences::PATH_PREFERENCES.contains(&key.as_str())
                && !path.is_empty()
            {
                self.check_agent_sees(path)?;
                if crate::preferences::DESTINATION_PREFERENCES.contains(&key.as_str()) {
                    self.check_destination(key, path)?;
                }
            }
        }
        let mut outcome = None;
        Settings::try_update(|s| {
            let raw = s.vault_preferences.get(self.vault.root());
            let current = settings_revision(raw);
            if current != expected_revision {
                outcome = Some(Err(Error::Conflict {
                    path: "vault preferences".into(),
                    current_hash: current,
                }));
                return Ok(((), false));
            }
            let mut patch = patch.clone();
            if let Some(serde_json::Value::Object(changes)) = patch.get("folder_colors") {
                let mut colors = raw
                    .and_then(|r| r.get("folder_colors"))
                    .and_then(|c| c.as_object())
                    .cloned()
                    .unwrap_or_default();
                for (folder, color) in changes {
                    if color.is_null() {
                        colors.remove(folder);
                    } else {
                        colors.insert(folder.clone(), color.clone());
                    }
                }
                patch.insert("folder_colors".into(), serde_json::Value::Object(colors));
            }
            match crate::preferences::VaultPreferences::patched(raw, &patch) {
                Ok(value) => {
                    let revised = self.revised_preferences(Some(&value));
                    s.vault_preferences
                        .insert(self.vault.root().to_path_buf(), value);
                    let changed = revised.is_ok();
                    outcome = Some(revised);
                    Ok(((), changed))
                }
                Err(error) => {
                    outcome = Some(Err(error));
                    Ok(((), false))
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        outcome.expect("the update ran")
    }

    /// Whether the agent's folder rules let it see `path` (always, for the app). A path that can't
    /// be resolved counts as not visible; unreadable rules are an error.
    fn agent_sees(&self, path: &str) -> Result<bool> {
        match self.check_read(path) {
            Ok(()) => Ok(true),
            Err(Error::NotFound(_) | Error::InvalidPath(_)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Refuses a setting that names a path hidden from the agent, as reading it would ("not
    /// found"). Invalid paths are left to the settings' own validation.
    /// A folder the person's own new notes or attachments go to must be one the caller could change
    /// directly: otherwise an agent could have the app write there for it, such as a workflow it
    /// wrote into the agents folder, a read-only folder, or one under review or outside its
    /// `--may-change` folders.
    fn check_destination(&self, key: &str, path: &str) -> Result<()> {
        let refused = || {
            Error::Denied(format!(
                "{key} can't be {path}: the person's new files would go where you can't change files directly"
            ))
        };
        // The vault's top level: only for a caller that may change it.
        if path.is_empty() {
            let blocked = self.source() != Source::App
                && (!self.change_allowed("")
                    || crate::settings::access_for(&self.rules()?, "").is_some());
            return if blocked { Err(refused()) } else { Ok(()) };
        }
        // A path that isn't valid is left for the preferences' own validation to refuse.
        let Ok(norm) = normalize(path) else {
            return Ok(());
        };
        self.check_write(&norm).map_err(|e| match e {
            Error::NotFound(_) | Error::InvalidPath(_) => e,
            _ => refused(),
        })?;
        if self.in_review(&norm) {
            return Err(refused());
        }
        Ok(())
    }

    fn check_agent_sees(&self, path: &str) -> Result<()> {
        match self.check_read(path) {
            Err(Error::InvalidPath(_)) | Ok(()) => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Template defaults as an agent sees them, with the revision `change_template_config` takes,
    /// both from one read of settings.json. Rules for folders or templates hidden from agents are
    /// left out (a change keeps them). Refused when the templates folder itself is hidden.
    pub fn revised_template_config(&self) -> Result<Revised<crate::templates::TemplateConfig>> {
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let raw = settings.templates.get(self.vault.root());
        let (mut config, revision) = (stored_template_config(raw)?, settings_revision(raw));
        self.check_templates_folder(&config)?;
        let mut visible = Vec::new();
        let mut hidden = Vec::new();
        for rule in config.rules {
            if !self.template_rule_hidden(&rule)? {
                visible.push(rule);
            } else if hidden.is_empty() {
                hidden.push("rules".to_string());
            }
        }
        config.rules = visible;
        Ok(Revised {
            value: config,
            revision,
            hidden,
        })
    }

    /// An agent's (or the CLI's) replacement of the template defaults: the templates folder and
    /// the per-folder rules. Rules hidden from the agent are kept. Refused without the `settings:`
    /// scope under `--may-change`, a conflict when the defaults changed since `expected_revision`
    /// was read, and validated as in the app.
    pub fn change_template_config(
        &self,
        config: crate::templates::TemplateConfig,
        expected_revision: &str,
    ) -> Result<Revised<crate::templates::TemplateConfig>> {
        self.check_app_write(AppScope::Settings)?;
        config.validate()?;
        self.check_agent_sees(&config.folder)?;
        for rule in &config.rules {
            self.check_agent_sees(&rule.folder)?;
            if let Some(template) = &rule.template {
                self.check_agent_sees(template)?;
            }
        }
        let mut outcome = None;
        Settings::try_update(|s| {
            let raw = s.templates.get(self.vault.root());
            let current = settings_revision(raw);
            if current != expected_revision {
                outcome = Some(Err(Error::Conflict {
                    path: "template defaults".into(),
                    current_hash: current,
                }));
                return Ok(((), false));
            }
            let merged = stored_template_config(raw).and_then(|stored| {
                self.check_templates_folder(&stored)?;
                let mut merged = config.clone();
                for rule in stored.rules {
                    if self.template_rule_hidden(&rule)? {
                        // A second rule for its folder would fail validation with an error about
                        // duplicates; say plainly that it's the person's, naming only the folder
                        // the agent gave.
                        let folder = rule.folder.to_lowercase();
                        if let Some(mine) =
                            config.rules.iter().find(|r| r.folder.to_lowercase() == folder)
                        {
                            return Err(Error::Denied(format!(
                                "{} already has a template default that's hidden from you, so only the person can change it (Settings › Templates)",
                                mine.folder
                            )));
                        }
                        // Their templates live in the templates folder: moving it would break
                        // rules the agent can't see or fix.
                        if !stored.folder.eq_ignore_ascii_case(&config.folder) {
                            return Err(Error::Denied(
                                "Some template defaults are for folders hidden from you, so only the person can move the templates folder (Settings › Templates)".into(),
                            ));
                        }
                        merged.rules.push(rule);
                    }
                }
                merged.validate()?;
                Ok(merged)
            });
            match merged.and_then(|m| {
                serde_json::to_value(&m)
                    .map_err(|e| Error::Invalid(e.to_string()))
                    .map(|v| (m, v))
            }) {
                Ok((m, value)) => {
                    let merged_hidden = m.rules.len() > config.rules.len();
                    let revision = settings_revision(Some(&value));
                    s.templates.insert(self.vault.root().to_path_buf(), value);
                    let hidden = if merged_hidden {
                        vec!["rules".to_string()]
                    } else {
                        Vec::new()
                    };
                    outcome = Some(Ok(Revised {
                        value: config.clone(),
                        revision,
                        hidden,
                    }));
                    Ok(((), true))
                }
                Err(error) => {
                    outcome = Some(Err(error));
                    Ok(((), false))
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        outcome.expect("the update ran")
    }

    /// Agents can't read or change template defaults kept in a folder hidden from them.
    fn check_templates_folder(&self, config: &crate::templates::TemplateConfig) -> Result<()> {
        if self.agent_sees(&config.folder)? {
            Ok(())
        } else {
            Err(Error::Denied(
                "Templates are kept in a folder hidden from agents, so their defaults are too"
                    .into(),
            ))
        }
    }

    pub(crate) fn template_rule_hidden(
        &self,
        rule: &crate::templates::TemplateRule,
    ) -> Result<bool> {
        Ok(!self.agent_sees(&rule.folder)?
            || match &rule.template {
                Some(t) => !self.agent_sees(t)?,
                None => false,
            })
    }

    /// The vault's folder rules (Settings › AI) as agents may read them: rules on or inside a
    /// hidden folder are left out and only counted, so the hidden folders' names don't leak.
    /// There is deliberately no agent path that changes them.
    pub fn agent_rules_view(&self) -> Result<AgentRulesView> {
        let rules = self.folder_rules()?;
        let visible: Vec<AgentRule> = rules
            .iter()
            .filter(|r| crate::settings::access_for(&rules, &r.path) != Some(Access::Hidden))
            .cloned()
            .collect();
        Ok(AgentRulesView {
            hidden_rules: rules.len() - visible.len(),
            rules: visible,
        })
    }

    pub fn template_config(&self) -> Result<crate::templates::TemplateConfig> {
        // Read strictly: unreadable settings must not quietly become "no template defaults".
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let config: crate::templates::TemplateConfig = match settings
            .templates
            .get(self.vault.root())
        {
            Some(raw) => serde_json::from_value(raw.clone()).map_err(|_| {
                Error::Invalid("Invalid template settings; repair in Settings › Templates".into())
            })?,
            None => Default::default(),
        };
        config.validate()?;
        Ok(config)
    }

    pub fn set_template_config(&self, config: crate::templates::TemplateConfig) -> Result<()> {
        if self.source() != Source::App {
            return Err(Error::Denied(
                "Template defaults are configured only in Settings".into(),
            ));
        }
        config.validate()?;
        let value = serde_json::to_value(config).map_err(|e| Error::Invalid(e.to_string()))?;
        Settings::update(|s| {
            s.templates.insert(self.vault.root().to_path_buf(), value);
            true
        })
        .map_err(|e| Error::io("settings.json", e))
    }

    pub fn list_templates(&self, path: Option<&str>) -> Result<crate::templates::TemplateList> {
        let config = self.template_config()?;
        let default = match path {
            Some(p) => {
                let p = crate::templates::note_path(p)?;
                self.check_read(&p)?;
                crate::templates::visible_default(self, &config, &p)?
            }
            None => Default::default(),
        };
        let mut templates: Vec<_> = self
            .files
            .list("", true)?
            .into_iter()
            .filter(|e| {
                !e.is_dir
                    && e.path.to_lowercase().ends_with(".md")
                    && crate::templates::within(&e.path, &config.folder)
            })
            .map(|e| crate::templates::TemplateEntry {
                path: e.path,
                name: e.name,
            })
            .collect();
        templates.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(crate::templates::TemplateList { templates, default })
    }

    pub fn render_template(
        &self,
        request: &crate::templates::TemplateRequest,
    ) -> Result<crate::templates::TemplatePreview> {
        self.check_read(&request.path)?;
        crate::templates::render(self, &self.template_config()?, request)
    }

    pub fn create_note(
        &self,
        request: &crate::templates::TemplateRequest,
    ) -> Result<crate::templates::CreatedNote> {
        self.check_write(&request.path)?;
        let preview = self.render_template(request)?;
        let written = self.files.create(&preview.path, &preview.content)?;
        Ok(crate::templates::CreatedNote {
            written,
            template: preview.template,
            rule_folder: preview.rule_folder,
        })
    }
}
