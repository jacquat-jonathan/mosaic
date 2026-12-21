import { sessionGeneration, vaultOperation } from "./vaultSession";
import { create } from "zustand";
import { api } from "../ipc/api";
import { prefs } from "./settings";
import type * as B from "../ipc/bindings";
import { errorMessage } from "../ipc/types";
import { isNoteWindow } from "../noteWindow";
import { t } from "../i18n";

/** As the core sends them: every field is present (`#[serde(default)]` only applies when it reads
 * them), and the choice fields are the values `VaultPreferences::validate` accepts. */
export type VaultPreferences = Required<B.VaultPreferences>;
export const DEFAULT_VAULT_PREFS: VaultPreferences = {
  version: 1,
  agents_folder: "Agents",
  daily_notes_enabled: false,
  daily_folder: "Daily",
  daily_template: "",
  daily_format: "YYYY-MM-DD",
  new_note_location: "current",
  new_note_folder: "",
  attachment_location: "next-to-note",
  attachment_folder: "",
  show_attachments_in_tree: false,
  show_hidden_files: false,
  allow_html_scripts: false,
  allow_html_internet: false,
  link_style: "wiki",
  startup_note: "",
  folder_colors: {},
  legacy_migrated: false,
};
/** `session`: the activation the preferences were loaded for; saves go to that one only. */
export const useVaultPreferences = create<{
  root: string | null;
  session: string;
  value: VaultPreferences;
  error: string | null;
}>(() => ({ root: null, session: "", value: DEFAULT_VAULT_PREFS, error: null }));
export const vaultPrefs = () => useVaultPreferences.getState().value;
let generation = 0;
export async function loadVaultPreferences(root: string) {
  const ticket = ++generation;
  const current = vaultOperation();
  const session = sessionGeneration();
  if (useVaultPreferences.getState().root !== root)
    useVaultPreferences.setState({ root, session, value: DEFAULT_VAULT_PREFS, error: null });
  else useVaultPreferences.setState({ session });
  try {
    let value = await api.vaultPreferences();
    if (ticket !== generation || !current()) return;
    // Settings of the vault are the main window's to write (the host refuses them from any other):
    // it moved the old ones over when it opened the vault, before a note window existed.
    if (!value.legacy_migrated && !isNoteWindow()) {
      const legacy = prefs();
      await api.setVaultPreferences(
        {
          daily_folder: legacy.dailyFolder,
          daily_template: legacy.dailyTemplate,
          new_note_location: legacy.newNoteLocation,
          legacy_migrated: true,
        },
        session,
      );
      if (!current()) return;
      value = await api.vaultPreferences();
    }
    if (ticket === generation && current()) useVaultPreferences.setState({ value, error: null });
  } catch (e) {
    if (ticket === generation && current()) useVaultPreferences.setState({ error: errorMessage(e) });
  }
}
export async function saveVaultPreferences(patch: Partial<VaultPreferences>) {
  const current = vaultOperation();
  const { root, session } = useVaultPreferences.getState();
  if (!root) throw new Error(t("Open a vault first"));
  await api.setVaultPreferences(patch, session);
  if (!current()) return;
  const value = await api.vaultPreferences();
  if (current() && useVaultPreferences.getState().root === root) useVaultPreferences.setState({ value });
}
