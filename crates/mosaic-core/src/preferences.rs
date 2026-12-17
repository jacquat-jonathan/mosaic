//! Vault-scoped configuration shared by every front end. Never moves user content.
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct VaultPreferences {
    pub version: u32,
    pub agents_folder: String,
    /// Show daily-note creation controls in the app. Existing notes remain ordinary files.
    pub daily_notes_enabled: bool,
    pub daily_folder: String,
    pub daily_template: String,
    #[cfg_attr(feature = "specta", specta(type = choices::DailyFormat))]
    pub daily_format: String,
    #[cfg_attr(feature = "specta", specta(type = choices::NewNoteLocation))]
    pub new_note_location: String,
    pub new_note_folder: String,
    #[cfg_attr(feature = "specta", specta(type = choices::AttachmentLocation))]
    pub attachment_location: String,
    pub attachment_folder: String,
    pub show_attachments_in_tree: bool,
    /// Shows hidden (dot-prefixed) files and folders such as `.claude/` in the app's file tree,
    /// view-only. `.git/` and Mosaic's own `.mosaic/` stay hidden (`vault::is_internal`). Agents,
    /// the CLI and the index never see hidden files, whatever this says.
    pub show_hidden_files: bool,
    /// Allows scripts by default in sandboxed HTML previews. Individual previews may override this
    /// for the current app session. Internet access is configured separately.
    pub allow_html_scripts: bool,
    /// Allows each HTML preview's listed external origins without a per-page prompt.
    /// Individual previews may block internet access for the current app session.
    pub allow_html_internet: bool,
    #[cfg_attr(feature = "specta", specta(type = choices::LinkStyle))]
    pub link_style: String,
    pub startup_note: String,
    pub folder_colors: BTreeMap<String, String>,
    /// Set once the app moved the per-app new-note and daily-note settings of Mosaic 0.17 and
    /// earlier into this vault's preferences.
    pub legacy_migrated: bool,
    /// Preferences a newer Mosaic wrote, kept on save (not part of the UI's type).
    #[serde(flatten)]
    #[cfg_attr(feature = "specta", specta(skip))]
    pub other: BTreeMap<String, serde_json::Value>,
}
/// The preferences an agent (or the CLI) may change with `Workspace::change_vault_preferences`.
/// Left out on purpose: `agents_folder` (where scheduled agents and their `may-change` live; an
/// agent could point it at a folder it may write and so grant itself permissions),
/// `allow_html_scripts` and `allow_html_internet` (the HTML preview sandbox's security),
/// `show_hidden_files` (it decides what the person's app reveals, and gives agents nothing),
/// `version` and `legacy_migrated` (bookkeeping), and preferences a newer Mosaic wrote.
pub const AGENT_PREFERENCES: &[&str] = &[
    "daily_notes_enabled",
    "daily_folder",
    "daily_template",
    "daily_format",
    "new_note_location",
    "new_note_folder",
    "attachment_location",
    "attachment_folder",
    "show_attachments_in_tree",
    "link_style",
    "startup_note",
    "folder_colors",
];

/// The agent-settable preferences that name a vault path.
pub(crate) const PATH_PREFERENCES: &[&str] = &[
    "daily_folder",
    "daily_template",
    "new_note_folder",
    "attachment_folder",
    "startup_note",
];

/// The path preferences naming a folder the app writes the person's new files into.
pub(crate) const DESTINATION_PREFERENCES: &[&str] =
    &["daily_folder", "new_note_folder", "attachment_folder"];

/// The values `validate` accepts, as types for the app's TypeScript bindings.
#[cfg(feature = "specta")]
#[allow(dead_code)]
mod choices {
    use serde::Serialize;

    #[derive(Serialize, specta::Type)]
    pub enum DailyFormat {
        #[serde(rename = "YYYY-MM-DD")]
        Iso,
        #[serde(rename = "DD-MM-YYYY")]
        DayFirst,
        #[serde(rename = "YYYYMMDD")]
        Compact,
    }
    #[derive(Serialize, specta::Type)]
    #[serde(rename_all = "kebab-case")]
    pub enum NewNoteLocation {
        Current,
        Root,
        Folder,
    }
    #[derive(Serialize, specta::Type)]
    #[serde(rename_all = "kebab-case")]
    pub enum AttachmentLocation {
        NextToNote,
        Folder,
    }
    #[derive(Serialize, specta::Type)]
    #[serde(rename_all = "kebab-case")]
    pub enum LinkStyle {
        Wiki,
        Markdown,
    }
}

impl Default for VaultPreferences {
    fn default() -> Self {
        Self {
            version: 1,
            agents_folder: "Agents".into(),
            daily_notes_enabled: false,
            daily_folder: "Daily".into(),
            daily_template: String::new(),
            daily_format: "YYYY-MM-DD".into(),
            new_note_location: "current".into(),
            new_note_folder: String::new(),
            attachment_location: "next-to-note".into(),
            attachment_folder: String::new(),
            show_attachments_in_tree: false,
            show_hidden_files: false,
            allow_html_scripts: false,
            allow_html_internet: false,
            link_style: "wiki".into(),
            startup_note: String::new(),
            folder_colors: BTreeMap::new(),
            legacy_migrated: false,
            other: BTreeMap::new(),
        }
    }
}
impl VaultPreferences {
    /// The stored preferences (`None`: the vault has none yet), checked. Stored preferences without
    /// `legacy_migrated` count as migrated: only a vault with no preferences yet still has the
    /// per-app settings of Mosaic 0.17 to copy in. Otherwise the stored value is read as it is.
    pub fn read(raw: Option<&serde_json::Value>) -> Result<Self> {
        let mut preferences: Self = match raw {
            Some(raw) => serde_json::from_value(raw.clone()).map_err(|e| {
                Error::Invalid(format!("Repair vault preferences in Settings: {e}"))
            })?,
            None => Self::default(),
        };
        preferences.validate()?;
        if raw.is_some_and(|raw| raw.get("legacy_migrated").is_none()) {
            preferences.legacy_migrated = true;
        }
        Ok(preferences)
    }

    pub fn patched(
        raw: Option<&serde_json::Value>,
        patch: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<serde_json::Value> {
        // A vault's first preferences start from the defaults without `legacy_migrated`: only the
        // app's copy of the 0.17 settings records it, and without it they count as migrated.
        let mut value = raw.cloned().unwrap_or_else(|| {
            let mut defaults = serde_json::to_value(Self::default()).expect("preferences");
            if let Some(defaults) = defaults.as_object_mut() {
                defaults.remove("legacy_migrated");
            }
            defaults
        });
        if value
            .get("version")
            .and_then(|v| v.as_u64())
            .is_some_and(|v| v != 1)
        {
            return Err(Error::Invalid(
                "A newer Mosaic version wrote these preferences; upgrade before changing them"
                    .into(),
            ));
        }
        value
            .as_object_mut()
            .ok_or_else(|| {
                Error::Invalid(
                    "Vault preferences must be an object; repair settings.json before saving"
                        .into(),
                )
            })?
            .extend(patch.clone());
        serde_json::from_value::<Self>(value.clone())
            .map_err(|e| Error::Invalid(e.to_string()))?
            .validate()?;
        Ok(value)
    }
    pub fn validate(&self) -> Result<()> {
        if self.version != 1 {
            return Err(Error::Invalid(
                "These vault preferences need a newer Mosaic version".into(),
            ));
        }
        for path in [
            &self.agents_folder,
            &self.daily_folder,
            &self.daily_template,
            &self.new_note_folder,
            &self.attachment_folder,
            &self.startup_note,
        ]
        .into_iter()
        .chain(self.folder_colors.keys())
        {
            if !path.is_empty() && crate::vault::normalize(path)? != *path {
                return Err(Error::Invalid(format!("Use a vault-relative path: {path}")));
            }
        }
        if self.agents_folder.is_empty() {
            return Err(Error::Invalid("Agents need a dedicated folder".into()));
        }
        for (value, choices) in [
            (
                self.daily_format.as_str(),
                &["YYYY-MM-DD", "DD-MM-YYYY", "YYYYMMDD"][..],
            ),
            (
                self.new_note_location.as_str(),
                &["current", "root", "folder"][..],
            ),
            (
                self.attachment_location.as_str(),
                &["next-to-note", "folder"][..],
            ),
            (self.link_style.as_str(), &["wiki", "markdown"][..]),
        ] {
            if !choices.contains(&value) {
                return Err(Error::Invalid(format!(
                    "Unsupported vault preference: {value}"
                )));
            }
        }
        if self
            .folder_colors
            .values()
            .any(|color| !["red", "orange", "green", "blue", "purple"].contains(&color.as_str()))
        {
            return Err(Error::Invalid(
                "Choose one of the folder color presets".into(),
            ));
        }
        Ok(())
    }
    pub fn date_format(&self) -> &'static str {
        match self.daily_format.as_str() {
            "DD-MM-YYYY" => "%d-%m-%Y",
            "YYYYMMDD" => "%Y%m%d",
            _ => "%Y-%m-%d",
        }
    }
    /// The folder daily notes go in, without stray slashes ("" for the vault root).
    pub fn daily_dir(&self) -> &str {
        self.daily_folder.trim_matches('/')
    }
    /// Where `day`'s note goes when it has none yet: `daily_dir()/<date in date_format()>.md`, as
    /// the UI's `dailyPath` (ui/src/daily.ts) names it. fixtures/daily-notes.json holds the cases.
    pub fn daily_path(&self, day: chrono::NaiveDate) -> String {
        let name = format!("{}.md", day.format(self.date_format()));
        match self.daily_dir() {
            "" => name,
            folder => format!("{folder}/{name}"),
        }
    }
    pub fn daily_date(&self, path: &str) -> Option<chrono::NaiveDate> {
        crate::days::daily_date(path).or_else(|| {
            let stem = crate::links::file_name(path).strip_suffix(".md")?;
            let date = chrono::NaiveDate::parse_from_str(stem, self.date_format()).ok()?;
            (date.format(self.date_format()).to_string() == stem).then_some(date)
        })
    }
    pub fn remap(&mut self, from: &str, to: &str) {
        let map =
            |path: &str| crate::paths::moved(path, from, to).unwrap_or_else(|| path.to_string());
        for path in [
            &mut self.agents_folder,
            &mut self.daily_folder,
            &mut self.daily_template,
            &mut self.new_note_folder,
            &mut self.attachment_folder,
            &mut self.startup_note,
        ] {
            *path = map(path);
        }
        self.folder_colors = self
            .folder_colors
            .iter()
            .map(|(path, color)| (map(path), color.clone()))
            .collect();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates_paths_and_unknown_fields() {
        let mut p = VaultPreferences {
            daily_format: "DD-MM-YYYY".into(),
            ..Default::default()
        };
        assert!(p.daily_date("Daily/08-10-2026.md").is_some());
        assert!(p.daily_date("Daily/2026-10-08.md").is_some());
        assert!(p.daily_date("31-02-2026.md").is_none());
        p.daily_folder = "../outside".into();
        assert!(p.validate().is_err());
        let mut p: VaultPreferences =
            serde_json::from_value(serde_json::json!({"future":true})).unwrap();
        p.remap("Agents", "People");
        assert_eq!(p.agents_folder, "People");
        assert_eq!(serde_json::to_value(p).unwrap()["future"], true);
    }

    /// The cases in fixtures/daily-notes.json, which the UI's daily.test.ts reads too.
    fn daily_cases() -> serde_json::Value {
        serde_json::from_str(include_str!("../../../fixtures/daily-notes.json")).unwrap()
    }
    fn with(folder: &str, format: &str) -> VaultPreferences {
        VaultPreferences {
            daily_folder: folder.into(),
            daily_format: format.into(),
            ..Default::default()
        }
    }

    #[test]
    fn daily_notes_are_named_as_the_shared_cases_say() {
        for c in daily_cases()["path"].as_array().unwrap() {
            let s = |key: &str| c[key].as_str().unwrap();
            let day = chrono::NaiveDate::parse_from_str(s("date"), "%Y-%m-%d").unwrap();
            assert_eq!(
                with(s("folder"), s("format")).daily_path(day),
                s("path"),
                "{}",
                c["why"]
            );
        }
    }

    #[test]
    fn daily_notes_are_recognised_as_the_shared_cases_say() {
        for c in daily_cases()["dayOf"].as_array().unwrap() {
            let s = |key: &str| c[key].as_str().unwrap();
            let day = with("", s("format")).daily_date(s("path"));
            assert_eq!(
                day.map(|d| d.to_string()).as_deref(),
                c["date"].as_str(),
                "{}",
                c["why"]
            );
        }
    }
}
