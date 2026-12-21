// The mock's tag rename runs the cases the core's runs (crates/mosaic-core/src/tags.rs).
import { expect, test } from "vitest";
import shared from "../../../../fixtures/tag-rename.json";
import { isValidTag, normalizeTag, renameTagIn, tagRename, UNSAFE } from "./tagRename";

type Case = {
  why: string;
  from: string;
  to: string;
  text: string;
  result?: string | null;
  occurrences?: number;
  refused?: boolean;
};

for (const c of shared.notes as Case[])
  test(`tag rename: ${c.why}`, () => {
    const got = renameTagIn(c.text, tagRename(c.from, c.to));
    if (c.refused) expect(got).toBe(UNSAFE);
    else if (c.result == null) expect(got).toBeNull();
    else expect(got).toEqual({ text: c.result, occurrences: c.occurrences });
  });

test("a tag's name is read as the core reads it", () => {
  for (const c of shared.names) {
    const name = normalizeTag(c.name);
    expect(name, c.why).toBe(c.normal);
    expect(isValidTag(name), c.why).toBe(c.valid);
  }
});

test("a nested tag keeps what follows the renamed part", () => {
  const rename = tagRename("Project", "work");
  expect(rename("project")).toBe("work");
  expect(rename("PROJECT/Alpha/x")).toBe("work/Alpha/x");
  expect(rename("projects")).toBeNull();
  expect(rename("my/project")).toBeNull();
});
