// What a click on an ambiguous link does after opening the nearest match: say that other files
// match too, and offer them. Kept apart from links.ts, which imports no app state.

import { useUi } from "./state/ui";
import { useWorkspace } from "./state/workspace";
import { useVault } from "./state/vault";
import { errorMessage } from "./ipc/types";
import { linkMatches } from "./links";

/** A vault path as shown to the person: notes without `.md`. */
const shown = (path: string) => path.replace(/\.md$/i, "");

/**
 * After a link written as `target` opened `matches[0]` (see `linkMatches`): when other files match
 * too, a status message names what opened and offers the others in a picker. Does nothing for a link
 * that only one file matches.
 */
export function offerOtherMatches(target: string, matches: string[], newTab: boolean): void {
  if (matches.length < 2) return;
  const [opened, ...others] = matches;
  const what = matches.every((p) => /\.md$/i.test(p)) ? "notes" : "files";
  const written = target
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\/+/, "");
  const named = written.includes("/") ? `match “${written}”` : `are named “${written}”`;
  const ui = useUi.getState();
  ui.showMessage({
    text: `${matches.length} ${what} ${named} — opened ${shown(opened)}`,
    tone: "info",
    action: {
      label: "Open another…",
      run: () =>
        useUi.getState().openPicker({
          placeholder: `Open another “${written}”…`,
          items: others.map((p) => ({ id: p, label: shown(p) })),
          hint: "↵ open · esc cancel",
          onPick: (item) =>
            void useWorkspace
              .getState()
              .open(item.id, { newTab })
              .catch((cause) =>
                useVault.getState().setError(`Couldn't open “${shown(item.id)}”: ${errorMessage(cause)}`),
              ),
        }),
    },
  });
}

/**
 * After a link written as `target` in `fromPath` (null: no note) opened `opened`: offers the other
 * files the link could mean, if any (see `offerOtherMatches`). Nothing when it opened an exact path,
 * a unique name or an alias.
 */
export function offerIfAmbiguous(
  target: string,
  markdown: boolean,
  fromPath: string | null,
  opened: string,
  newTab: boolean,
): void {
  const matches = linkMatches(target, useVault.getState().entries, fromPath, markdown);
  if (matches[0] === opened) offerOtherMatches(target, matches, newTab);
}
