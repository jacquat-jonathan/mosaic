//! The app's side of `mosaic_core::open_notes`: it reports which files its tabs and note windows
//! hold, and shows the notes other processes (an agent over MCP, `mosaic open`) asked it to.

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

/// The files open in the main window's tabs changed: `active` is the one in front, when that tab
/// holds a file. Stored for `get_open_notes`, together with the notes in windows of their own
/// (`note_windows.rs`), where the note in a note window in front is the active one.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn report_open_notes(
    state: State<AppState>,
    windows: State<crate::note_windows::NoteWindows>,
    active: Option<String>,
    open: Vec<String>,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    crate::note_windows::report_tabs(&windows, &VaultState::open(ws.vault.root())?, active, open)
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
        // A note in a window of its own is shown there: one window per file.
        if crate::note_windows::show_if_open(app, ws, &path) {
            continue;
        }
        let _ = app.emit(
            "open-note",
            OpenNote {
                session: session.clone(),
                path,
            },
        );
    }
}
