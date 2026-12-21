// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useVault } from "../state/vault";
const mocks = vi.hoisted(() => ({ fileUrl: vi.fn(), getDocument: vi.fn() }));
vi.mock("../ipc/api", async (original) => ({
  ...(await original<typeof import("../ipc/api")>()),
  fileUrl: mocks.fileUrl,
}));
vi.mock("./pdfEngine", () => ({ pdfjs: { getDocument: mocks.getDocument } }));
import { PdfViewer } from "./PdfViewer";
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
test("late file URLs cannot start PDF workers after the viewer closes", async () => {
  let finish!: (url: string) => void;
  mocks.fileUrl.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<PdfViewer path="old.pdf" />);
  expect(screen.getByRole("status").textContent).toContain("Loading PDF");
  view.unmount();
  await act(async () => finish("data:application/pdf;base64,YQ=="));
  expect(mocks.getDocument).not.toHaveBeenCalled();
});
test("PDF failures offer a fresh read without retaining the failed document", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  mocks.fileUrl.mockResolvedValue("data:application/pdf;base64,YQ==");
  const destroy = vi.fn().mockResolvedValue(undefined);
  mocks.getDocument
    .mockReturnValueOnce({ promise: Promise.reject(new Error("invalid PDF")), destroy })
    .mockReturnValueOnce({ promise: new Promise(() => {}), destroy });
  render(<PdfViewer path="broken.pdf" />);
  expect((await screen.findByRole("alert")).textContent).toContain("invalid PDF");
  fireEvent.click(screen.getByRole("button", { name: "Retry PDF" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("Loading PDF");
  await act(async () => {});
  expect(mocks.fileUrl).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledOnce();
});
test("PDFs load with the bundled decoders, CMaps, fonts and colour profile", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  mocks.fileUrl.mockResolvedValue("mosaic-asset://cap/vault/scan.pdf");
  mocks.getDocument.mockReturnValue({ promise: new Promise(() => {}), destroy: vi.fn() });
  render(<PdfViewer path="scan.pdf" />);
  await act(async () => {});
  const at = (folder: string) => new URL(`pdfjs/${folder}/`, document.baseURI).href;
  expect(mocks.getDocument).toHaveBeenCalledWith({
    url: "mosaic-asset://cap/vault/scan.pdf",
    cMapUrl: at("cmaps"),
    iccUrl: at("iccs"),
    standardFontDataUrl: at("standard_fonts"),
    wasmUrl: at("wasm"),
  });
});
test("pages far from view give up their bitmap and keep their place", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  type Watcher = { margin: string; notify: (hit: boolean) => void; targets: Element[] };
  const watchers: Watcher[] = [];
  class FakeIntersection {
    targets: Element[] = [];
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options?: { rootMargin?: string }) {
      watchers.push({
        margin: options?.rootMargin ?? "",
        notify: (hit) => callback([{ isIntersecting: hit }]),
        targets: this.targets,
      });
    }
    observe(el: Element) {
      this.targets.push(el);
    }
    disconnect() {}
  }
  class FakeResize {
    constructor(private callback: () => void) {}
    observe() {
      this.callback();
    }
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  vi.stubGlobal("ResizeObserver", FakeResize);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
  try {
    const cleanupPage = vi.fn(() => true);
    const renderPage = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 130 * scale }),
      render: renderPage,
      cleanup: cleanupPage,
    };
    const doc = { numPages: 3, getPage: vi.fn(async () => page) };
    mocks.fileUrl.mockResolvedValue("mosaic-asset://cap/vault/long.pdf");
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });
    render(<PdfViewer path="long.pdf" />);
    const first = await screen.findByRole("img", { name: "Page 1" });
    // The canvas shows before its page is drawn (and jsdom gives it a default width), so wait for
    // the first two pages to be drawn rather than for one tick.
    await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(2));
    const canvas = first as HTMLCanvasElement;
    expect(canvas.width).toBeGreaterThan(0);
    const holder = canvas.parentElement!;
    const far = watchers.find((w) => w.margin === "2400px" && w.targets.includes(holder))!;
    const near = watchers.find((w) => w.margin === "600px" && w.targets.includes(holder))!;
    // A page that was never drawn is not loaded just to be released.
    const third = screen.getByRole("img", { name: "Page 3" }).parentElement!;
    act(() => watchers.find((w) => w.margin === "2400px" && w.targets.includes(third))!.notify(false));
    await act(async () => {});
    expect(doc.getPage).not.toHaveBeenCalledWith(3);
    act(() => far.notify(false));
    await act(async () => {});
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(cleanupPage).toHaveBeenCalledOnce();
    expect(holder.style.minHeight).toBe("600px");
    act(() => near.notify(true));
    await act(async () => {});
    expect(canvas.width).toBeGreaterThan(0);
    expect(renderPage).toHaveBeenCalledTimes(3);
    expect(holder.style.minHeight).toBe("");
  } finally {
    // Unmount while the observers are still stubbed: a mounted page's pending effects would
    // otherwise run after the stubs are gone.
    cleanup();
    Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    vi.unstubAllGlobals();
  }
});
test("an embed with a start page shows that page and the ones after it", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  try {
    const doc = { numPages: 10, getPage: vi.fn(() => new Promise(() => {})) };
    mocks.fileUrl.mockResolvedValue("mosaic-asset://cap/vault/sample.pdf");
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });
    const pages = async () =>
      (await screen.findAllByRole("img", { name: /^Page \d+$/ })).map((p) => p.getAttribute("aria-label"));
    const view = render(<PdfViewer path="sample.pdf" maxPages={3} compact startPage={2} />);
    expect(await pages()).toEqual(["Page 2", "Page 3", "Page 4"]);
    expect(view.container.textContent).toContain("From page 2 of 10");
    expect(view.container.textContent).toContain("6 more pages");
    view.unmount();
    // Without a start page, the first pages as before; past the end, the last page.
    const first = render(<PdfViewer path="sample.pdf" maxPages={3} compact />);
    expect(await pages()).toEqual(["Page 1", "Page 2", "Page 3"]);
    expect(first.container.textContent).not.toContain("From page");
    first.unmount();
    render(<PdfViewer path="sample.pdf" maxPages={3} compact startPage={12} />);
    expect(await pages()).toEqual(["Page 10"]);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});
