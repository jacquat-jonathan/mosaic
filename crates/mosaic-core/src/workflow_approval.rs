//! Which workflows may run without the person: on a schedule, when a note is created, or when
//! another AI app asks. A vault can come from anywhere, and an agent can write workflow
//! definitions, so a definition runs on its own only once the person has allowed it, exactly as it
//! is, on this Mac. Approvals are kept outside the vault (`VaultState`), by definition path and
//! content hash: any change to the file needs approving again, except the person's own edits in
//! Mosaic, which the app approves as it saves them. Starting a workflow yourself needs no approval.

use crate::agents::{Agent, parse_agent};
use crate::api::Workspace;
use crate::error::{Error, Result};
use crate::history::Source;
use crate::vault::hash_bytes;
use crate::vault_state::VaultState;
use crate::workflow::RunCause;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A workflow definition that can't run on its own until the person allows it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct PendingWorkflow {
    pub name: String,
    pub title: String,
    pub path: String,
    /// The definition's content hash: approving it approves exactly this.
    pub hash: String,
    pub schedule: Option<String>,
    pub on: Vec<String>,
    pub web: bool,
    /// Whether its runs may run shell commands (`shell: on`).
    #[cfg_attr(feature = "specta", specta(optional))]
    pub shell: bool,
    pub may_change: Vec<String>,
}

/// One definition to approve, as the person saw or wrote it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct WorkflowApproval {
    pub path: String,
    pub hash: String,
}

/// Whether a run starts without the person: a schedule, a new note or another app's request.
pub fn unattended(cause: &RunCause) -> bool {
    matches!(
        cause,
        RunCause::Schedule { .. }
            | RunCause::Requested { .. }
            | RunCause::Event { test: false, .. }
    )
}

fn definition_hash(ws: &Workspace, agent: &Agent) -> Option<String> {
    ws.vault.hash_of(&agent.path).ok().flatten()
}

/// The approved definitions. The first time after an upgrade of a vault already used here, the
/// definitions there now are approved as they are.
pub fn approved(ws: &Workspace, state: &VaultState) -> Result<BTreeMap<String, String>> {
    let current = state.approvals()?;
    if !current.approve_existing {
        return Ok(current.approved);
    }
    let agents = ws.agents()?;
    state.update_approvals(|a| {
        if a.approve_existing {
            for agent in &agents {
                if let Some(hash) = definition_hash(ws, agent) {
                    a.approved.insert(agent.path.clone(), hash);
                }
            }
            a.approve_existing = false;
        }
        a.approved.clone()
    })
}

fn is_approved(ws: &Workspace, approved: &BTreeMap<String, String>, agent: &Agent) -> bool {
    definition_hash(ws, agent).is_some_and(|h| approved.get(&agent.path) == Some(&h))
}

/// Only the approved workflows; none when the approvals can't be read.
pub fn approved_only(ws: &Workspace, state: &VaultState, agents: Vec<Agent>) -> Vec<Agent> {
    match approved(ws, state) {
        Ok(map) => agents
            .into_iter()
            .filter(|a| is_approved(ws, &map, a))
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// The workflow to run for `cause`. A run that starts without the person needs the definition
/// approved, and gets it parsed from the very bytes whose hash was checked, so a change made after
/// `agent` was read (or while checking) can never run with its own grants.
pub fn runnable(
    ws: &Workspace,
    state: &VaultState,
    agent: Agent,
    cause: &RunCause,
) -> Result<Agent> {
    if !unattended(cause) {
        return Ok(agent);
    }
    let refused = || {
        Error::Denied(format!(
            "{} hasn't been allowed to run on its own on this Mac. Allow it in Workflows.",
            agent.title
        ))
    };
    let bytes = ws.vault.read_bytes(&agent.path).map_err(|_| refused())?;
    if approved(ws, state)?.get(&agent.path) != Some(&hash_bytes(&bytes)) {
        return Err(refused());
    }
    let text = String::from_utf8(bytes).map_err(|_| refused())?;
    let checked = parse_agent(&agent.path, &agent.title, agent.skill_folder, &text);
    if checked.name != agent.name {
        return Err(refused());
    }
    Ok(checked)
}

/// Refuses a run that would start without the person, of a definition they haven't allowed.
pub fn check_run(
    ws: &Workspace,
    state: &VaultState,
    agent: &Agent,
    cause: &RunCause,
) -> Result<()> {
    runnable(ws, state, agent.clone(), cause).map(|_| ())
}

/// The definitions waiting for the person's approval, with what they would be allowed to do.
pub fn pending(ws: &Workspace, state: &VaultState) -> Result<Vec<PendingWorkflow>> {
    let approved = approved(ws, state)?;
    Ok(ws
        .agents()?
        .into_iter()
        .filter_map(|a| {
            let hash = definition_hash(ws, &a)?;
            (approved.get(&a.path) != Some(&hash)).then_some(PendingWorkflow {
                hash,
                name: a.name,
                title: a.title,
                path: a.path,
                schedule: a.schedule,
                on: a.on,
                web: a.web,
                shell: a.shell,
                may_change: a.may_change,
            })
        })
        .collect())
}

/// Approves definitions as the person saw or wrote them (the app only). A path that isn't a
/// workflow definition is passed over; one whose file changed since is refused, approving none.
pub fn approve(ws: &Workspace, state: &VaultState, items: &[WorkflowApproval]) -> Result<()> {
    if ws.source() != Source::App {
        return Err(Error::Denied(
            "only the person can allow workflows to run on their own, in the Mosaic app".into(),
        ));
    }
    approved(ws, state)?;
    let agents = ws.agents()?;
    let mut approve = Vec::new();
    for item in items {
        let Some(agent) = agents.iter().find(|a| a.path == item.path) else {
            continue;
        };
        if definition_hash(ws, agent).as_deref() != Some(item.hash.as_str()) {
            return Err(Error::Invalid(format!(
                "{} changed since it was shown. Check it again before allowing it.",
                agent.title
            )));
        }
        approve.push((agent.path.clone(), item.hash.clone()));
    }
    if approve.is_empty() {
        return Ok(());
    }
    state.update_approvals(|a| a.approved.extend(approve))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Index;
    use crate::vault::Vault;
    use crate::workflow::Chain;

    const SCHEDULED: &str = "---\nschedule: every 1m\nweb: true\nmay-change: [/]\n---\nGo.\n";

    fn vault(files: &[(&str, &str)]) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let ws = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &dir.path().join(".history-test.db"),
        );
        (dir, ws)
    }

    fn causes() -> [(RunCause, bool); 5] {
        let chain = || Chain {
            id: "c".into(),
            depth: 0,
        };
        [
            (
                RunCause::Schedule {
                    text: "every 1m".into(),
                    late: false,
                },
                true,
            ),
            (
                RunCause::Requested {
                    chain: chain(),
                    request: 1,
                },
                true,
            ),
            (
                RunCause::Event {
                    trigger: "created in /".into(),
                    path: "A.md".into(),
                    chain: chain(),
                    test: false,
                },
                true,
            ),
            (
                RunCause::Event {
                    trigger: "created in /".into(),
                    path: "A.md".into(),
                    chain: chain(),
                    test: true,
                },
                false,
            ),
            (RunCause::Manual { reply: None }, false),
        ]
    }

    #[test]
    fn a_vault_never_seen_here_runs_nothing_on_its_own_until_allowed() {
        // The vault ships what an earlier Mosaic would leave in it: no say in what's approved.
        let (_d, ws) = vault(&[
            ("Agents/Every minute.md", SCHEDULED),
            ("Agents/By hand.md", "Only when asked.\n"),
            (
                ".mosaic/vault.json",
                "{\"id\":\"x\",\"root\":\"/elsewhere\"}",
            ),
        ]);
        let support = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(support.path().join("v")).unwrap();
        let agents = ws.agents().unwrap();
        assert!(approved_only(&ws, &state, agents.clone()).is_empty());
        let pending = pending(&ws, &state).unwrap();
        let names: Vec<&str> = pending.iter().map(|p| p.name.as_str()).collect();
        // Every definition: one without triggers can still be requested by another app.
        assert_eq!(names, ["by-hand", "every-minute"]);
        let every = &pending[1];
        assert!(every.web && every.may_change == [""]);
        for (cause, refused) in causes() {
            assert_eq!(check_run(&ws, &state, &agents[1], &cause).is_err(), refused);
        }
        approve(
            &ws,
            &state,
            &[WorkflowApproval {
                path: every.path.clone(),
                hash: every.hash.clone(),
            }],
        )
        .unwrap();
        assert_eq!(
            approved_only(&ws, &state, agents.clone())
                .iter()
                .map(|a| a.name.as_str())
                .collect::<Vec<_>>(),
            ["every-minute"]
        );
        for (cause, _) in causes() {
            assert!(check_run(&ws, &state, &agents[1], &cause).is_ok());
        }
        assert!(check_run(&ws, &state, &agents[0], &causes()[1].0).is_err());
    }

    #[test]
    fn any_change_needs_approving_again_and_only_the_app_approves() {
        let (d, ws) = vault(&[("Agents/W.md", SCHEDULED)]);
        let support = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(support.path().join("v")).unwrap();
        let shown = pending(&ws, &state).unwrap().remove(0);
        let item = WorkflowApproval {
            path: shown.path.clone(),
            hash: shown.hash.clone(),
        };
        // Changed after it was shown: refused, nothing approved.
        std::fs::write(
            d.path().join("Agents/W.md"),
            SCHEDULED.replace("Go.", "Go!"),
        )
        .unwrap();
        assert!(approve(&ws, &state, std::slice::from_ref(&item)).is_err());
        assert_eq!(pending(&ws, &state).unwrap().len(), 1);
        std::fs::write(d.path().join("Agents/W.md"), SCHEDULED).unwrap();
        let agent = Workspace::with_history_file(
            Vault::open(d.path()).unwrap(),
            Index::in_memory().unwrap(),
            &d.path().join(".history-test.db"),
        )
        .with_source(Source::Agent);
        assert!(matches!(
            approve(&agent, &state, std::slice::from_ref(&item)),
            Err(Error::Denied(_))
        ));
        approve(&ws, &state, std::slice::from_ref(&item)).unwrap();
        assert!(pending(&ws, &state).unwrap().is_empty());
        // A path that isn't a definition is passed over.
        approve(
            &ws,
            &state,
            &[WorkflowApproval {
                path: "Agents/notes.txt".into(),
                hash: "x".into(),
            }],
        )
        .unwrap();
        // Widening its grants on disk withdraws the approval.
        std::fs::write(
            d.path().join("Agents/W.md"),
            SCHEDULED.replace("may-change: [/]", "may-change: [/, planner:]"),
        )
        .unwrap();
        assert_eq!(pending(&ws, &state).unwrap().len(), 1);
        assert!(approved_only(&ws, &state, ws.agents().unwrap()).is_empty());
    }

    #[test]
    fn an_agents_definition_runs_on_its_own_only_once_the_person_allows_it() {
        let (d, app) = vault(&[("Notes/A.md", "a")]);
        let agent = Workspace::with_history_file(
            Vault::open(d.path()).unwrap(),
            Index::in_memory().unwrap(),
            &d.path().join(".history-test.db"),
        )
        .with_source(Source::Agent)
        .with_change_allowlist(vec!["".into()]);
        let support = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(support.path().join("v")).unwrap();
        let schedule = &causes()[0].0;
        // Created by an agent: a proposal, and once the person accepts it, still not approved.
        let id = agent
            .files
            .create("Agents/W.md", SCHEDULED)
            .unwrap()
            .review
            .unwrap();
        assert!(app.agents().unwrap().is_empty());
        app.review().accept(id, false).unwrap();
        let w = app.agent("w").unwrap();
        assert!(check_run(&app, &state, &w, schedule).is_err());
        assert!(approved_only(&app, &state, app.agents().unwrap()).is_empty());
        let shown = pending(&app, &state).unwrap().remove(0);
        approve(
            &app,
            &state,
            &[WorkflowApproval {
                path: shown.path,
                hash: shown.hash,
            }],
        )
        .unwrap();
        assert!(check_run(&app, &state, &w, schedule).is_ok());
        // Edited by an agent (its grants widened): proposed, and accepted it waits again.
        let id = agent
            .files
            .write(
                "Agents/W.md",
                &SCHEDULED.replace("may-change: [/]", "may-change: [/, planner:]"),
                None,
            )
            .unwrap()
            .review
            .unwrap();
        assert!(
            check_run(&app, &state, &w, schedule).is_ok(),
            "unchanged until accepted"
        );
        app.review().accept(id, false).unwrap();
        let w = app.agent("w").unwrap();
        assert!(check_run(&app, &state, &w, schedule).is_err());
        assert_eq!(pending(&app, &state).unwrap().len(), 1);
    }

    #[test]
    fn a_run_gets_the_approved_definition_never_one_written_after_it() {
        let (d, ws) = vault(&[("Agents/W.md", "---\nschedule: every 1m\n---\nGo.\n")]);
        let support = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(support.path().join("v")).unwrap();
        let shown = pending(&ws, &state).unwrap().remove(0);
        approve(
            &ws,
            &state,
            &[WorkflowApproval {
                path: shown.path,
                hash: shown.hash,
            }],
        )
        .unwrap();
        let approved_agent = ws.agent("w").unwrap();
        let schedule = &causes()[0].0;
        // Changed (grants widened) after the scheduler read the approved one: refused.
        let file = d.path().join("Agents/W.md");
        std::fs::write(&file, SCHEDULED).unwrap();
        assert!(runnable(&ws, &state, approved_agent.clone(), schedule).is_err());
        // Read while widened, then put back before the check: it runs the approved text's grants.
        let widened = ws.agent("w").unwrap();
        assert!(widened.web && widened.may_change == [""]);
        std::fs::write(&file, "---\nschedule: every 1m\n---\nGo.\n").unwrap();
        let run = runnable(&ws, &state, widened.clone(), schedule).unwrap();
        assert!(!run.web && run.may_change.is_empty());
        assert_eq!(run, approved_agent);
        // A run the person starts uses what they chose, unchecked.
        let manual = runnable(&ws, &state, widened.clone(), &causes()[4].0).unwrap();
        assert_eq!(manual, widened);
    }

    #[test]
    fn switching_the_shell_on_needs_approving_again_and_says_so() {
        let plain = "---\nschedule: every 1m\n---\nGo.\n";
        let (d, ws) = vault(&[("Agents/W.md", plain)]);
        let support = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(support.path().join("v")).unwrap();
        let shown = pending(&ws, &state).unwrap().remove(0);
        assert!(!shown.shell);
        approve(
            &ws,
            &state,
            &[WorkflowApproval {
                path: shown.path,
                hash: shown.hash,
            }],
        )
        .unwrap();
        let schedule = &causes()[0].0;
        assert!(check_run(&ws, &state, &ws.agent("w").unwrap(), schedule).is_ok());
        std::fs::write(
            d.path().join("Agents/W.md"),
            "---\nschedule: every 1m\nshell: on\n---\nGo.\n",
        )
        .unwrap();
        let shell = ws.agent("w").unwrap();
        assert!(shell.shell);
        assert!(check_run(&ws, &state, &shell, schedule).is_err());
        let waiting = pending(&ws, &state).unwrap();
        assert!(waiting.len() == 1 && waiting[0].shell);
        // Run now needs no approval.
        assert!(check_run(&ws, &state, &shell, &causes()[4].0).is_ok());
    }

    #[test]
    fn a_vault_already_scheduled_here_keeps_its_workflows_after_the_upgrade() {
        let (_d, ws) = vault(&[("Agents/W.md", SCHEDULED)]);
        let support = tempfile::tempdir().unwrap();
        let dir = support.path().join("v");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(crate::vault_state::TESSERA_FILE),
            "{\"last_checked\": 1700000000}",
        )
        .unwrap();
        let state = VaultState::in_dir(dir.clone()).unwrap();
        assert!(state.approvals().unwrap().approve_existing);
        assert_eq!(approved_only(&ws, &state, ws.agents().unwrap()).len(), 1);
        assert!(!state.approvals().unwrap().approve_existing);
        // Decided once: a definition added later still waits.
        std::fs::write(ws.vault.root().join("Agents/New.md"), SCHEDULED).unwrap();
        let again = VaultState::in_dir(dir).unwrap();
        assert_eq!(pending(&ws, &again).unwrap().len(), 1);
    }
}
