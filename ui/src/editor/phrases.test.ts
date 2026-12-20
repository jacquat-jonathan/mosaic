import { EditorState } from "@codemirror/state";
import { afterEach, expect, test } from "vitest";
import { install } from "../i18n";
import { editorPhrases } from "./phrases";

afterEach(() => install({ language: "en" }));

test("English leaves CodeMirror's words alone; another language replaces the ones it translates", () => {
  expect(EditorState.create({ extensions: editorPhrases() }).phrase("match case")).toBe("match case");
  install({
    language: "fr",
    translate: (key) => (key === "code editor\u0004match case" ? "respecter la casse" : undefined),
  });
  const state = EditorState.create({ extensions: editorPhrases() });
  expect(state.phrase("match case")).toBe("respecter la casse");
  expect(state.phrase("regexp")).toBe("regexp");
  expect(state.facet(EditorState.phrases)).toEqual([{ "match case": "respecter la casse" }]);
});
