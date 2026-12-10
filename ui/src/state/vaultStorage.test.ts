// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test } from "vitest";
import { useVault } from "./vault";
import { vaultStorageKey } from "./vaultStorage";

const open = (root: string, vault_id?: string) =>
  useVault.setState({ vault: { root, name: "v", session: { root, generation: "1", vault_id } } as never });

beforeEach(() => localStorage.clear());
afterEach(() => useVault.setState({ vault: null }));

test("per-vault state follows the vault's id when its folder is renamed", () => {
  localStorage.setItem("mosaic:layout:/Users/me/Notes", "old layout");
  open("/Users/me/Notes", "id-1");
  const key = vaultStorageKey("layout", "/Users/me/Notes");
  expect(key).toBe("mosaic:layout:vault:id-1");
  // Copied once from the folder's key, which stays.
  expect(localStorage.getItem(key)).toBe("old layout");
  expect(localStorage.getItem("mosaic:layout:/Users/me/Notes")).toBe("old layout");
  localStorage.setItem(key, "new layout");

  open("/Users/me/Vault", "id-1"); // the same vault, renamed in Finder
  expect(localStorage.getItem(vaultStorageKey("layout", "/Users/me/Vault"))).toBe("new layout");
  // Once the id has its own entry, the folder's entry never overwrites it.
  localStorage.setItem("mosaic:layout:/Users/me/Vault", "stale");
  expect(localStorage.getItem(vaultStorageKey("layout", "/Users/me/Vault"))).toBe("new layout");
});

test("a vault left a moment ago keeps writing under its id; one without an id uses its folder", () => {
  open("/A", "id-a");
  expect(vaultStorageKey("chats", "/A")).toBe("mosaic:chats:vault:id-a");
  open("/B", "id-b");
  expect(vaultStorageKey("chats", "/A")).toBe("mosaic:chats:vault:id-a");
  open("/C");
  expect(vaultStorageKey("chats", "/C")).toBe("mosaic:chats:/C");
  useVault.setState({ vault: null });
  expect(vaultStorageKey("chats", "/D")).toBe("mosaic:chats:/D");
});
