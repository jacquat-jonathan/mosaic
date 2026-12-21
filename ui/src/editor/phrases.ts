// CodeMirror's own words (its search panel, folding, completion list) in the interface's language.
// In English the map is empty, so CodeMirror shows its built-in English exactly as before.
import { EditorState, type Extension } from "@codemirror/state";
import { msgc, t, type MessageKey } from "../i18n";

/** CodeMirror's phrase (its English, the key CodeMirror looks up) and our key for it. */
const PHRASES: [phrase: string, key: MessageKey][] = [
  ["Find", msgc("code editor", "Find")],
  ["Replace", msgc("code editor", "Replace")],
  ["next", msgc("code editor", "next")],
  ["previous", msgc("code editor", "previous")],
  ["all", msgc("code editor", "all")],
  ["match case", msgc("code editor", "match case")],
  ["regexp", msgc("code editor", "regexp")],
  ["by word", msgc("code editor", "by word")],
  ["replace", msgc("code editor", "replace")],
  ["replace all", msgc("code editor", "replace all")],
  ["close", msgc("code editor", "close")],
  ["current match", msgc("code editor", "current match")],
  ["on line", msgc("code editor", "on line")],
  ["replaced $ matches", msgc("code editor", "replaced $ matches")],
  ["replaced match on line $", msgc("code editor", "replaced match on line $")],
  ["Go to line", msgc("code editor", "Go to line")],
  ["go", msgc("code editor", "go")],
  ["Completions", msgc("code editor", "Completions")],
  ["folded code", msgc("code editor", "folded code")],
  ["unfold", msgc("code editor", "unfold")],
  ["Control character", msgc("code editor", "Control character")],
];

/** The phrases that differ from CodeMirror's English, for `EditorState.phrases`. */
export function editorPhrases(): Extension {
  const shown: Record<string, string> = {};
  for (const [phrase, key] of PHRASES) {
    const text = t(key);
    if (text !== phrase) shown[phrase] = text;
  }
  return EditorState.phrases.of(shown);
}
