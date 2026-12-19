//! The app's side of `mosaic_core::open_notes`: it reports which files its tabs hold, and shows
//! the notes other processes (an agent over MCP, `mosaic open`) asked it to.

use crate::{AppState, CmdResult, VaultSession};
use mosaic_core::open_notes;
use mosaic_core::vault_state::VaultState;
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

/// A note to show in a tab, for the vault activation it was asked of.
#[derive(Serialize, Clone)]
struct OpenNote {
    session: VaultSession,
    path: String,
}

/// The files open in the window's tabs changed: `active` is the one in front, when that tab
/// holds a file. Stored for `get_open_notes`.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn report_open_notes(
    state: State<AppState>,
    active: Option<String>,
    open: Vec<String>,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    open_notes::report(&VaultState::open(ws.vault.root())?, active, open)
}

/// Tells the window to show the notes that were asked for since the last poll. A vault that has
/// no state folder has no requests, and isn't given one for looking.
pub(crate) fn poll(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
    let Ok(Some(state)) = VaultState::peek(ws.vault.root()) else {
        return;
    };
    let now = chrono::Utc::now().timestamp();
    let Ok(paths) = open_notes::take_open_requests(&state, now) else {
        return;
    };
    if paths.is_empty() {
        return;
    }
    // Asked of a vault that is no longer the open one: nothing to show.
    let Some(session) = app.state::<AppState>().session_for(ws) else {
        return;
    };
    for path in paths {
        let _ = app.emit(
            "open-note",
            OpenNote {
                session: session.clone(),
                path,
            },
        );
    }
}
