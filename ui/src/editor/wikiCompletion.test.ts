// @vitest-environment jsdom
import { CompletionContext, type Completion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import { type EditorContext, editorContext } from "./context";
import { wikiCompletion } from "./setup";

function complete(doc: string, label: string) {
  const context = {
    path: "From.md",
    linkCandidates: () => [
      { label: "Plain", detail: "" },
      { label: "Figure #3.png", detail: "Images/Figure #3.png", markdown: "[Figure #3.png](Images/Figure%20%233.png)" },
    ],
  } as unknown as EditorContext;
  const pos = doc.indexOf("|");
  const text = doc.replace("|", "");
  const view = new EditorView({
    parent: document.body.appendChild(document.createElement("div")),
    state: EditorState.create({ doc: text, selection: { anchor: pos }, extensions: [editorContext.of(context)] }),
  });
  try {
    const result = wikiCompletion(new CompletionContext(view.state, pos, true))!;
    const option = result.options.find((o) => o.label === label)!;
    if (typeof option.apply === "function") option.apply(view, option as Completion, result.from, pos);
    else view.dispatch({ changes: { from: result.from, to: pos, insert: option.apply ?? option.label } });
    return view.state.doc.toString();
  } finally {
    view.destroy();
  }
}

test("a name `[[…]]` can't hold completes to a Markdown link, embed or not", () => {
  expect(complete("See [[Fig| now", "Figure #3.png")).toBe("See [Figure #3.png](Images/Figure%20%233.png) now");
  expect(complete("See ![[Fig|]] now", "Figure #3.png")).toBe("See ![Figure #3.png](Images/Figure%20%233.png) now");
  expect(complete("See [[Pl| now", "Plain")).toBe("See [[Plain]] now");
});
