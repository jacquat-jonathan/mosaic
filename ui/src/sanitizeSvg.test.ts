// @vitest-environment jsdom
import { expect, test } from "vitest";
import { sanitizeMathHtml, sanitizeMermaidSvg, sanitizeSvg } from "./sanitizeSvg";

test("removes scripts, event handlers and javascript links from SVG", () => {
  const out = sanitizeSvg(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script>' +
      '<a xlink:href="javascript:alert(3)" href="javascript:alert(4)"><text onclick="alert(5)">hi</text></a></svg>',
  );
  expect(out).not.toMatch(/onload|onclick|<script|javascript:/i);
  expect(out).toContain("<text>hi</text>");
});

test("keeps what diagrams need: styles, markers, gradients and text", () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.n{fill:red}</style>' +
    '<defs><marker id="m"><path d="M0,0 L1,1"/></marker><linearGradient id="g"><stop offset="0"/></linearGradient></defs>' +
    '<g class="node"><rect class="n" width="5" height="5" marker-end="url(#m)"/>' +
    '<text x="1" y="1" font-size="3">Label</text></g></svg>';
  const out = sanitizeSvg(svg);
  for (const part of ["<style>", "<marker", "<linearGradient", 'marker-end="url(#m)"', "Label"]) {
    expect(out).toContain(part);
  }
});

test("sanitizes Mermaid SVG while retaining foreignObject labels", () => {
  const out = sanitizeMermaidSvg(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><foreignObject>' +
      '<div xmlns="http://www.w3.org/1999/xhtml"><span onclick="alert(2)">Safe label</span>' +
      "<script>alert(3)</script></div></foreignObject><style>.node{fill:red}</style>" +
      '<a href="javascript:alert(4)"><text>Link</text></a></svg>',
  );
  expect(out).not.toMatch(/onload|onclick|<script|javascript:/i);
  expect(out).toContain("<foreignObject>");
  expect(out).toContain("Safe label");
  expect(out).toContain("<style>");
});

test("Mermaid labels and formulas can't carry forms or inputs, and formulas keep their TeX annotation", () => {
  const svg = sanitizeMermaidSvg(
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div><form action="https://x.test"><input name="p"/><button formaction="https://y.test">Go</button></form>Label</div></foreignObject></svg>',
  );
  expect(svg).toContain("Label");
  expect(svg).not.toMatch(/<form|<input|<button|action=/i);
  const math = sanitizeMathHtml(
    '<span class="katex"><math><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x</annotation></semantics></math><form><input></form><span style="height:1em">x</span></span>',
  );
  expect(math).toContain('<annotation encoding="application/x-tex">x</annotation>');
  expect(math).toContain('style="height:1em"');
  expect(math).not.toMatch(/<form|<input/i);
});

test("cleaning Mermaid output twice keeps labels with line breaks and non-breaking spaces", () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g class="node" id="flowchart-A-0"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span>One<br/>Two end</span></div></foreignObject></g></svg>';
  const once = sanitizeMermaidSvg(svg);
  const twice = sanitizeMermaidSvg(once);
  expect(twice).toBe(once);
  const host = document.createElement("div");
  host.innerHTML = twice;
  const label = host.querySelector("svg g#flowchart-A-0 foreignObject span")!;
  expect(label.textContent).toBe("OneTwo\u00a0end");
  expect(label.querySelectorAll("br")).toHaveLength(1);
});

test("Mermaid output serialised as HTML (<br>, &nbsp;) is read instead of dropped", () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g class="node" id="flowchart-B-1"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span>One<br>Two&nbsp;end</span></div></foreignObject></g></svg>';
  const clean = sanitizeMermaidSvg(svg);
  const host = document.createElement("div");
  host.innerHTML = clean;
  const label = host.querySelector("svg g#flowchart-B-1 foreignObject span")!;
  expect(label.textContent).toBe("OneTwo end");
  expect(label.querySelectorAll("br")).toHaveLength(1);
  expect(sanitizeMermaidSvg(clean)).toBe(clean);
  expect(sanitizeMermaidSvg("<svg><g>broken")).not.toContain("<script");
});
