// @vitest-environment jsdom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { forceParsing } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { editorContext, type EditorContext } from "./context";
import { livePreview } from "./livePreview";
import { mountMediaEmbed } from "./mediaEmbed";
import { MediaWidget } from "./widgets";

/** IntersectionObserver that reports only when the test says the element came near the screen. */
const observed: { callback: IntersectionObserverCallback; elements: Element[]; off: boolean }[] = [];
class ObserverMock {
  entry: (typeof observed)[number];
  constructor(callback: IntersectionObserverCallback) {
    this.entry = { callback, elements: [], off: false };
    observed.push(this.entry);
  }
  observe(el: Element) {
    this.entry.elements.push(el);
  }
  disconnect() {
    this.entry.off = true;
  }
}
const scrollIntoView = (el: Element) => {
  for (const o of observed)
    if (!o.off && o.elements.includes(el))
      o.callback([{ isIntersecting: true, target: el } as IntersectionObserverEntry], o as never);
};

const context = (resolve: (target: string) => string | null = (t) => `Media/${t}`) =>
  ({
    path: "Notes/Clips.md",
    resolve: vi.fn(resolve),
    openLink: vi.fn(),
    openExternal: vi.fn(),
    openTag: vi.fn(),
    openFile: vi.fn(),
    fileUrl: vi.fn(async (path: string) => `mosaic-asset://localhost/cap/vault/${path}`),
    readText: vi.fn(async () => ""),
    importDrop: vi.fn(() => null),
    linkCandidates: vi.fn(() => []),
  }) as unknown as EditorContext;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  observed.length = 0;
  vi.stubGlobal("IntersectionObserver", ObserverMock);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("embedded clips get a player in live preview; a remote one is not loaded", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const doc =
    "![[clip.mp4|320]]\n\n![[voice.m4a]]\n\n![memo](rec/talk.mov)\n\n![far](https://example.test/x.mp4)\n\n![[gone.wav]]\n\nEnd\n";
  const ctx = context((t) => (t === "gone.wav" ? null : `Media/${t}`));
  const view = new EditorView({
    parent: document.body.appendChild(document.createElement("div")),
    state: EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("End") },
      extensions: [editorContext.of(ctx), markdown({ base: markdownLanguage }), livePreview()],
    }),
  });
  forceParsing(view, doc.length, 1000);
  view.dispatch({ selection: { anchor: doc.indexOf("End") } });
  try {
    const embeds = [...view.dom.querySelectorAll<HTMLElement>(".cm-embed-media")];
    expect(embeds.map((e) => e.className.replace(/ mosaic-ds| editor-controls/g, ""))).toEqual([
      "cm-embed-media cm-embed-media--video",
      "cm-embed-media cm-embed-media--audio",
      "cm-embed-media cm-embed-media--video",
      "cm-embed-media cm-embed-media--video cm-embed-missing",
      "cm-embed-media cm-embed-media--audio cm-embed-missing",
    ]);
    expect(embeds[3].textContent).toBe("Remote video not loaded (offline mode): https://example.test/x.mp4");
    expect(embeds[4].textContent).toBe("Missing file: gone.wav");
    // Nothing plays, or is even fetched, until a clip comes near the screen.
    expect(view.dom.querySelector("video, audio")).toBeNull();
    expect(ctx.fileUrl).not.toHaveBeenCalled();
    scrollIntoView(embeds[0]);
    await vi.waitFor(() => expect(embeds[0].querySelector("video")).toBeTruthy());
    const video = embeds[0].querySelector("video")!;
    await vi.waitFor(() => expect(video.getAttribute("src")).toBe("mosaic-asset://localhost/cap/vault/Media/clip.mp4"));
    expect(video.controls).toBe(true);
    expect(video.preload).toBe("metadata");
    expect(video.autoplay).toBe(false);
    expect(embeds[0].style.width).toBe("320px");
    expect(view.dom.querySelectorAll("video, audio")).toHaveLength(1);
    scrollIntoView(embeds[2]);
    await vi.waitFor(() =>
      expect(embeds[2].querySelector("video")?.getAttribute("src")).toContain("Media/rec/talk.mov"),
    );
    expect(embeds[2].querySelector(".cm-embed-media-name")?.textContent).toBe("talk.mov");
  } finally {
    view.destroy();
  }
});

test("a scrolled-away or deleted embed stops its player; one that never loaded never fetches", async () => {
  const ctx = context();
  const widget = new MediaWidget("Media/a.wav", "a.wav", "audio", null, ctx);
  const shown = widget.toDOM();
  document.body.append(shown);
  scrollIntoView(shown);
  await vi.waitFor(() => expect(shown.querySelector("audio")?.getAttribute("src")).toBeTruthy());
  const audio = shown.querySelector("audio")!;
  widget.destroy(shown);
  expect(audio.pause).toHaveBeenCalled();
  expect(audio.hasAttribute("src")).toBe(false);
  const never = widget.toDOM();
  widget.destroy(never);
  scrollIntoView(never);
  await settle();
  expect(never.querySelector("audio")).toBeNull();
  expect(widget.eq(new MediaWidget("Media/a.wav", "a.wav", "audio", null, ctx))).toBe(true);
  expect(widget.eq(new MediaWidget("Media/a.wav", "a.wav", "audio", 200, ctx))).toBe(false);
});

test("only one embedded player plays at a time", async () => {
  const ctx = context();
  const one = document.body.appendChild(document.createElement("div"));
  const two = document.body.appendChild(document.createElement("div"));
  mountMediaEmbed(one, { path: "a.mp3", name: "a.mp3", kind: "audio", width: null, ctx });
  mountMediaEmbed(two, { path: "b.mp4", name: "b.mp4", kind: "video", width: null, ctx });
  const a = one.querySelector("audio")!;
  const b = two.querySelector("video")!;
  Object.defineProperty(a, "paused", { value: false, configurable: true });
  b.dispatchEvent(new Event("play"));
  expect(a.pause).toHaveBeenCalledTimes(1);
  expect(a.paused).toBe(true);
});

test("the player keeps its keys from the editor, but not ⌘ shortcuts", () => {
  const el = document.body.appendChild(document.createElement("div"));
  mountMediaEmbed(el, { path: "a.mp3", name: "a.mp3", kind: "audio", width: null, ctx: context() });
  const outside = vi.fn();
  document.body.addEventListener("keydown", outside);
  const audio = el.querySelector("audio")!;
  audio.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  audio.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(outside).not.toHaveBeenCalled();
  audio.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true }));
  expect(outside).toHaveBeenCalledTimes(1);
});

test("a clip the player can't decode says so and offers to open the file", async () => {
  const ctx = context();
  const el = document.body.appendChild(document.createElement("div"));
  mountMediaEmbed(el, { path: "Media/odd.webm", name: "odd.webm", kind: "video", width: null, ctx });
  const video = el.querySelector("video")!;
  await vi.waitFor(() => expect(video.getAttribute("src")).toBeTruthy());
  video.dispatchEvent(new Event("error"));
  expect(el.textContent).toContain("Mosaic can't play “odd.webm”");
  expect(el.querySelector("video")).toBeNull();
  el.querySelector("button")!.click();
  expect(ctx.openFile).toHaveBeenCalledWith("Media/odd.webm");
  // A file the asset protocol refused fails the same way.
  const refused = document.body.appendChild(document.createElement("div"));
  mountMediaEmbed(refused, {
    path: "x.mp3",
    name: "x.mp3",
    kind: "audio",
    width: null,
    ctx: { ...ctx, fileUrl: vi.fn(async () => Promise.reject(new Error("no"))) },
  });
  await vi.waitFor(() => expect(refused.textContent).toContain("Mosaic can't play “x.mp3”"));
});
