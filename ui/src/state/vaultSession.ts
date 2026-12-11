export interface VaultSession {
  root: string;
  generation: string;
  vault_id?: string | null;
}

type Activation = { session?: VaultSession | null } | null;
let activeVault: () => Activation = () => null;

/** Installed by the vault store without making the IPC layer import the UI store graph. */
export function bindVaultSession(read: () => Activation) {
  activeVault = read;
}

/** The open vault's session (root, generation, id), if any. */
export function activeSession(): VaultSession | null {
  return activeVault()?.session ?? null;
}

/** Capture the activation object, not just its root: reopening A is a new lifetime. */
export function vaultOperation(): () => boolean {
  const vault = activeVault();
  return () => activeVault() === vault;
}

/** Native events always carry a session. Legacy browser fixtures without a session stay usable. */
export function isCurrentSession(session?: VaultSession): boolean {
  const active = activeVault()?.session;
  return active
    ? !!session &&
        active.root === session.root &&
        active.generation === session.generation &&
        active.vault_id === session.vault_id
    : !session;
}

/** Expected generation for native asset requests; stale render work cannot mint a new grant. */
export function assetGeneration(): string {
  const generation = activeVault()?.session?.generation;
  if (!generation) throw new Error("No active asset session");
  return generation;
}

/**
 * The activation a mutating command is meant for; the host refuses it (`stale_session`) once another
 * vault, or another activation of the same one, is open. Empty only for test fixtures without a session.
 */
export function sessionGeneration(): string {
  return activeVault()?.session?.generation ?? "";
}
