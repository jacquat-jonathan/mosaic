// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("./ipc/api", async (original) => ({
  ...(await original<typeof import("./ipc/api")>()),
  openExternal: mocks.openExternal,
}));
import { handleRenderedLinkClick, renderMarkdown } from "./markdown";
import { installNavigationGuard } from "./navigationGuard";
import { sanitizeSvg } from "./sanitizeSvg";

const notes: Record<string, string> = { "Folder/Note.md": "Folder/Note.md", Ideas: "Ideas.md" };
const resolve = vi.fn((target: string, _markdown: boolean) => notes[target] ?? null);
const openNote = vi.fn();
let host: HTMLDivElement;
let remove: () => void;
const start = location.href;

beforeEach(() => {
  host = document.createElement("div");
  host.addEventListener("click", (e) => handleRenderedLinkClick(e, { resolve, openNote }));
  document.body.append(host);
  remove = installNavigationGuard();
});
afterEach(() => {
  remove();
  host.remove();
  vi.clearAllMocks();
});

/** Clicks the first match and says whether the browser's own action (navigation) was cancelled. */
function click(selector: string, init: MouseEventInit = {}) {
  const el = host.querySelector(selector)!;
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}
const settle = () => new Promise((r) => setTimeout(r));

test("a web link in rendered Markdown opens in the browser, not in the window", async () => {
  host.innerHTML = renderMarkdown("[docs](https://example.com/docs) and https://example.org");
  expect(click('a[href="https://example.com/docs"]')).toBe(true);
  expect(click('a[href="https://example.org"]')).toBe(true);
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/docs");
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.org");
  expect(location.href).toBe(start);
  await settle();
  expect(openNote).not.toHaveBeenCalled();
});

test("a relative link opens the note it names, read from the attribute as written", async () => {
  host.innerHTML = renderMarkdown("[Note](Folder/Note.md#Heading) [space](My%20Note.md)");
  expect(click('a[href^="Folder"]', { metaKey: true })).toBe(true);
  await settle();
  expect(resolve).toHaveBeenCalledWith("Folder/Note.md", true);
  expect(openNote).toHaveBeenCalledWith("Folder/Note.md", true, "Heading");
  click('a[href^="My"]');
  expect(resolve).toHaveBeenCalledWith("My Note.md", true);
  expect(mocks.openExternal).not.toHaveBeenCalled();
});

test("wikilinks open their note", async () => {
  host.innerHTML = renderMarkdown("See [[Ideas]]");
  expect(click("[data-target]")).toBe(true);
  await settle();
  expect(resolve).toHaveBeenCalledWith("Ideas", false);
  expect(openNote).toHaveBeenCalledWith("Ideas.md", false, null);
});

test("a link to a PDF page passes the page on, Markdown or wikilink", async () => {
  notes["Docs/sample.pdf"] = "Docs/sample.pdf";
  notes["sample.pdf"] = "Docs/sample.pdf";
  try {
    host.innerHTML = renderMarkdown("[p. 2](Docs/sample.pdf#page=2) [[sample.pdf#page=3]] [[sample.pdf]]");
    click('a[href^="Docs"]');
    expect(resolve).toHaveBeenLastCalledWith("Docs/sample.pdf", true);
    expect(openNote).toHaveBeenLastCalledWith("Docs/sample.pdf", false, "page=2");
    click('[data-page="3"]');
    expect(resolve).toHaveBeenLastCalledWith("sample.pdf", false);
    expect(openNote).toHaveBeenLastCalledWith("Docs/sample.pdf", false, "page=3");
    click("[data-target]:not([data-page])");
    expect(openNote).toHaveBeenLastCalledWith("Docs/sample.pdf", false, null);
  } finally {
    delete notes["Docs/sample.pdf"];
    delete notes["sample.pdf"];
  }
});

test("an SVG link with xlink:href (Graphviz URL) opens in the browser", () => {
  host.innerHTML = sanitizeSvg(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><g><a xlink:href="https://example.com/node"><text>a</text></a></g></svg>',
  );
  expect(click("text")).toBe(true);
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/node");
});

test("other schemes and in-page anchors do nothing", async () => {
  host.innerHTML = '<a href="file:///etc/hosts">f</a><a href="tauri://localhost/x">t</a><a href="#top">top</a>';
  expect(click('a[href^="file"]')).toBe(true);
  expect(click('a[href^="tauri"]')).toBe(true);
  click('a[href="#top"]');
  await settle();
  expect(mocks.openExternal).not.toHaveBeenCalled();
  expect(openNote).not.toHaveBeenCalled();
});

test("a failure to open the note is reported", async () => {
  const onError = vi.fn();
  const failing = document.createElement("span");
  failing.dataset.target = "Ideas";
  document.body.append(failing);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: failing });
  handleRenderedLinkClick(event, {
    resolve,
    openNote: () => Promise.reject(new Error("gone")),
    onError,
  });
  await settle();
  expect(onError).toHaveBeenCalledWith(new Error("gone"));
  failing.remove();
});

test("the window's guard cancels links no host handles, but keeps downloads and forms from navigating", () => {
  const bare = document.createElement("div");
  bare.innerHTML =
    '<a id="out" href="https://example.com">x</a><svg><a id="svg" href="Other.md"><text>y</text></a></svg>' +
    '<map><area id="area" href="https://example.com/area"></map><a id="dl" href="blob:x" download="x.ics">d</a>' +
    '<a id="hash" href="#here">h</a><form id="form" action="https://example.com"></form>';
  document.body.append(bare);
  const fire = (id: string, type = "click") => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    bare.querySelector(`#${id}`)!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(fire("out")).toBe(true);
  expect(fire("svg")).toBe(true);
  expect(fire("area")).toBe(true);
  expect(fire("out", "auxclick")).toBe(true);
  expect(fire("dl")).toBe(false);
  expect(fire("hash")).toBe(false);
  const submit = new Event("submit", { bubbles: true, cancelable: true });
  bare.querySelector("form")!.dispatchEvent(submit);
  expect(submit.defaultPrevented).toBe(true);
  expect(location.href).toBe(start);
  expect(mocks.openExternal).not.toHaveBeenCalled();
  bare.remove();
});

test("onOpen hears which link opened which note, so an ambiguous one can offer the others", () => {
  const onOpen = vi.fn();
  const other = document.createElement("div");
  other.innerHTML = '<a data-target="Ideas">Ideas</a><a href="Folder/Note.md">Note</a><a data-target="Nope">x</a>';
  other.addEventListener("click", (e) => handleRenderedLinkClick(e, { resolve, openNote, onOpen }));
  document.body.append(other);
  other.querySelector<HTMLElement>('[data-target="Ideas"]')!.click();
  expect(onOpen).toHaveBeenLastCalledWith("Ideas", false, "Ideas.md", false);
  other.querySelector<HTMLElement>('[href="Folder/Note.md"]')!.click();
  expect(onOpen).toHaveBeenLastCalledWith("Folder/Note.md", true, "Folder/Note.md", false);
  other.querySelector<HTMLElement>('[data-target="Nope"]')!.click();
  expect(onOpen).toHaveBeenCalledTimes(2);
  other.remove();
});

test("a footnote link scrolls to its footnote within the rendered note", () => {
  host.innerHTML = renderMarkdown("Claim[^1]\n\n[^1]: Source");
  const note = host.querySelector<HTMLElement>("section.footnotes li")!;
  const scroll = vi.fn();
  note.scrollIntoView = scroll;
  expect(click("sup.footnote-ref a")).toBe(true);
  expect(scroll).toHaveBeenCalledOnce();
  expect(openNote).not.toHaveBeenCalled();
  expect(location.href).toBe(start);
  const ref = host.querySelector<HTMLElement>("sup.footnote-ref a")!;
  ref.scrollIntoView = vi.fn();
  click("a.footnote-backref");
  expect(ref.scrollIntoView).toHaveBeenCalledOnce();
});
