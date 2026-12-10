// The app window must never navigate away from Mosaic: a link in rendered content (a chat answer, a
// diagram, a print preview) would replace the whole app with that page, with no way back. Hosts open
// links themselves (`handleRenderedLinkClick` in markdown.ts); this net cancels the browser's own
// navigation for any link or form they don't, in the capture phase so nothing can stop it first.
// Downloads (`download` links, as the Board and Calendar exports use) and in-page `#` links still work.

const XLINK = "http://www.w3.org/1999/xlink";

function navigatingLink(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest("a, area");
  if (!link || link.hasAttribute("download")) return null;
  const href = link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href") ?? link.getAttribute("xlink:href");
  if (href === null || href.startsWith("#")) return null;
  return link;
}

export function installNavigationGuard(doc: Document = document): () => void {
  const onClick = (e: MouseEvent) => {
    if (navigatingLink(e.target)) e.preventDefault();
  };
  const onSubmit = (e: Event) => e.preventDefault();
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("auxclick", onClick, true);
  doc.addEventListener("submit", onSubmit, true);
  return () => {
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("auxclick", onClick, true);
    doc.removeEventListener("submit", onSubmit, true);
  };
}
