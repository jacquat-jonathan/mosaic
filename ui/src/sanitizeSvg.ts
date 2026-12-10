import DOMPurify from "dompurify";

/**
 * Cleans SVG markup from a renderer (Graphviz, canvases) before it is put into the page. Renderers
 * copy attributes from the diagram source (DOT `URL`/`href`, labels…) into the SVG, so scripts,
 * event handlers and `javascript:` links are removed here instead of relying on the CSP alone.
 * Mermaid is sanitized separately with an HTML+SVG profile so its `foreignObject` labels survive.
 */
export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}

/** Controls a diagram or formula has no use for: nothing rendered may post or collect input. */
const NO_FORMS = {
  FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option"],
  FORBID_ATTR: ["action", "formaction"],
};

/**
 * Cleans KaTeX's HTML (with its MathML and SVG parts) before it enters the page or an export. KaTeX
 * doesn't emit links or forms unless told to trust input; this is a second boundary. Its inline
 * styles are kept: formulas are laid out with them.
 */
export function sanitizeMathHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, svg: true, mathMl: true },
    // KaTeX keeps the TeX source in MathML's <annotation>; dropping the tag would leave it as visible text.
    ADD_TAGS: ["semantics", "annotation"],
    ADD_ATTR: ["encoding"],
    ...NO_FORMS,
  });
}

/** Cleans Mermaid's SVG while retaining the HTML labels it emits inside `foreignObject`. Mermaid
 * also renders with `securityLevel: "strict"`; this second boundary protects the HTML preview from
 * renderer regressions without requiring arbitrary page scripts. */
/**
 * The SVG as an XML document. Mermaid serialises its output as HTML, so labels can hold `<br>` or
 * `&nbsp;`, which aren't XML: such markup is read with the HTML parser and converted instead.
 */
function parseSvg(svg: string): Element | null {
  const parser = new DOMParser();
  const broken = (doc: Document) => doc.getElementsByTagName("parsererror").length > 0;
  let parsed = parser.parseFromString(svg, "image/svg+xml");
  if (broken(parsed)) {
    const element = parser.parseFromString(`<body>${svg}`, "text/html").body.querySelector("svg");
    if (!element) return null;
    // The HTML parser keeps `xmlns` as plain attributes; the serializer writes namespaces itself.
    for (const el of [element, ...element.querySelectorAll("*")]) el.removeAttribute("xmlns");
    parsed = parser.parseFromString(new XMLSerializer().serializeToString(element), "image/svg+xml");
    if (broken(parsed)) return null;
  }
  return parsed.documentElement;
}

export function sanitizeMermaidSvg(svg: string): string {
  const root = parseSvg(svg);
  if (!root || root.localName !== "svg") return "";
  const labels = [...root.querySelectorAll("foreignObject")].map((foreignObject, index) => {
    // `xmlns` is dropped here: the serializer writes the XHTML namespace itself, and a copied attribute
    // would be a duplicate that makes the SVG unreadable.
    const html = DOMPurify.sanitize(foreignObject.innerHTML, {
      USE_PROFILES: { html: true },
      ...NO_FORMS,
      FORBID_ATTR: [...NO_FORMS.FORBID_ATTR, "xmlns"],
    });
    foreignObject.replaceChildren();
    foreignObject.setAttribute("data-mosaic-mermaid-label", String(index));
    return html;
  });
  const cleanSvg = DOMPurify.sanitize(new XMLSerializer().serializeToString(root), {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ADD_TAGS: ["foreignObject"],
    ...NO_FORMS,
  });
  const container = document.createElement("div");
  container.innerHTML = cleanSvg;
  for (const foreignObject of container.querySelectorAll<SVGElement>("foreignObject")) {
    const index = Number(foreignObject.dataset.mosaicMermaidLabel);
    if (Number.isInteger(index) && labels[index] !== undefined) foreignObject.innerHTML = labels[index];
    foreignObject.removeAttribute("data-mosaic-mermaid-label");
  }
  // Serialised as XML, so the result parses as SVG again (`<br/>`, no `&nbsp;`) and cleaning it twice
  // (the HTML preview cleans whatever its renderer returns) changes nothing.
  const xml = new XMLSerializer();
  return [...container.childNodes].map((node) => xml.serializeToString(node)).join("");
}
