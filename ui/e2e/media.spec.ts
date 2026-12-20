import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** A tiny WAV generated here (no checked-in binary): 800 silent 8-bit mono samples at 4 kHz, 0.2 s. */
const WAV_SECONDS = 0.2;
function wavBytes(): number[] {
  const samples = 800;
  const out: number[] = [];
  const text = (s: string) => out.push(...[...s].map((c) => c.charCodeAt(0)));
  const u32 = (n: number) => out.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255);
  const u16 = (n: number) => out.push(n & 255, (n >> 8) & 255);
  text("RIFF");
  u32(36 + samples);
  text("WAVEfmt ");
  u32(16);
  u16(1); // PCM
  u16(1); // mono
  u32(4000); // samples a second
  u32(4000); // bytes a second
  u16(1); // bytes a frame
  u16(8); // bits a sample
  text("data");
  u32(samples);
  for (let i = 0; i < samples; i++) out.push(128);
  return out;
}

async function addWav(page: Page, path: string) {
  await page.evaluate(
    async ([p, bytes]) => {
      await window.__mosaic.mockInvoke("import_file", { path: p, bytes: new Uint8Array(bytes as number[]) });
      window.__mosaic.external([p as string]);
    },
    [path, wavBytes()] as const,
  );
}

async function showAttachments(page: Page) {
  await page.evaluate(async () => {
    const url = "/src/state/vaultPreferences.ts";
    const prefs = await import(/* @vite-ignore */ url);
    await prefs.saveVaultPreferences({ show_attachments_in_tree: true });
  });
}

test("an audio file opened from the tree plays in a player that has the keyboard", async ({ vault: page }) => {
  await addWav(page, "Media/chime.wav");
  await showAttachments(page);
  await page.getByRole("treeitem", { name: /^Media/ }).click();
  await page.getByRole("treeitem", { name: /^chime\.wav/ }).click();
  const region = page.getByRole("region", { name: "Media file: chime.wav" });
  await expect(region.getByRole("heading", { name: "chime.wav" })).toBeVisible();
  const player = region.locator("audio");
  await expect(player).toBeVisible();
  await expect(player).toBeFocused();
  // Its details load (and only those: nothing plays by itself).
  await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.duration)).toBeCloseTo(WAV_SECONDS, 2);
  expect(await player.evaluate((el: HTMLAudioElement) => [el.paused, el.preload])).toEqual([true, "metadata"]);
});

test("a note embeds an audio clip as a player, and a pasted clip is saved and embedded", async ({ vault: page }) => {
  await addWav(page, "Media/chime.wav");
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("create_file", { path: "Clips.md", content: "# Clips\n\n![[chime.wav]]\n\nEnd\n", root: null });
    m.external(["Clips.md"]);
    await m.useWorkspace.getState().open("Clips.md", { newTab: true });
  });
  const embed = page.locator(".cm-embed-media--audio").first();
  await expect(embed.locator("audio")).toBeVisible();
  await expect(embed.locator(".cm-embed-media-name")).toHaveText("chime.wav");
  await expect
    .poll(() => embed.locator("audio").evaluate((el: HTMLAudioElement) => el.duration))
    .toBeCloseTo(WAV_SECONDS, 2);

  // A clip pasted into the note, as WebKit sends a copied file: saved beside the note and embedded.
  await page.locator(".cm-line", { hasText: "End" }).click();
  await page.locator(".cm-content").evaluate((el, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "memo.wav", { type: "audio/wav" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, wavBytes());
  await expect(page.locator(".cm-embed-media--audio audio")).toHaveCount(2);
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await window.__mosaic.mockInvoke<{ content: string }>("read_file", { path: "Clips.md" })).content,
      ),
    )
    .toMatch(/!\[\[Pasted audio \d{4}-\d\d-\d\d \d{6}\.wav\]\]/);
});
