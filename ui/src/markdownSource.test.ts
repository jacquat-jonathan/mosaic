import { expect, test } from "vitest";
import { decodeLinkUrl, markdownLinkPath, markdownLinkSubpath, splitFrontmatter } from "./markdownSource";
import { encodeUrlText } from "./links";
import shared from "../../fixtures/links.json";

test("frontmatter: empty, CRLF, trailing spaces and no closing fence", () => {
  expect(splitFrontmatter("---\n---\nBody")).toEqual({ yaml: "", body: "Body", fenceEnd: 7, end: 8 });
  expect(splitFrontmatter("--- \r\na: 1\r\n---  \r\nBody")).toEqual({
    yaml: "a: 1",
    body: "Body",
    fenceEnd: 17,
    end: 19,
  });
  expect(splitFrontmatter("---\na: 1\n---")).toEqual({ yaml: "a: 1", body: "", fenceEnd: 12, end: 12 });
  expect(splitFrontmatter("---\na: 1\n")).toBeNull();
  expect(splitFrontmatter("Text\n---\na: 1\n---\n")).toBeNull();
});

test("link URLs: every escape is decoded and malformed ones never throw", () => {
  expect(decodeLinkUrl("50%.png")).toBe("50%.png");
  expect(decodeLinkUrl("img.png?scale=100%")).toBe("img.png?scale=100%");
  expect(decodeLinkUrl("Q%26A%2C%20part%201.md")).toBe("Q&A, part 1.md");
  expect(decodeLinkUrl("C%23%20tips.md")).toBe("C# tips.md");
  expect(decodeLinkUrl("R%2bD.png")).toBe("R+D.png");
  expect(decodeLinkUrl("caf%C3%A9.md")).toBe("café.md");
  expect(decodeLinkUrl("caf%C3.md")).toBe("caf%C3.md");
  expect(decodeLinkUrl("end%2")).toBe("end%2");
  expect(decodeLinkUrl("Notes/%E2%9C%93 done.md")).toBe("Notes/✓ done.md");
  expect(markdownLinkPath("<Sales 50%.png>")).toBe("Sales 50%.png");
  expect(markdownLinkPath("C%23%20tips.md#Heading")).toBe("C# tips.md");
  expect(markdownLinkSubpath("C%23%20tips.md#My%20Heading")).toBe("My Heading");
  expect(markdownLinkSubpath("<Docs/sample.pdf#page=2>")).toBe("page=2");
  expect(markdownLinkSubpath("Docs/sample.pdf")).toBeNull();
  expect(markdownLinkSubpath("Docs/sample.pdf#")).toBeNull();
});

test("decoding undoes the encoding links are written with", () => {
  for (const c of shared.markdownUrl) expect(decodeLinkUrl(encodeUrlText(c.path))).toBe(c.path);
  for (const name of ["Q&A, part 1.md", "C# tips.md", "100%.md", "a (b) [c] ^d |e.md", "R+D=@$;?.png"])
    expect(decodeLinkUrl(encodeUrlText(name))).toBe(name);
});
