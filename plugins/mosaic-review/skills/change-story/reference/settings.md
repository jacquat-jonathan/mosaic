# Settings

Every key is optional; with no settings at all the skill searches the whole vault and asks before
creating a folder.

## Where they are read from

In order of precedence (the first that sets a key wins):

1. **Skill arguments**: `--folder <vault folder>` (the feature folder for this story), `--title <short title>`,
   `--pr`.
2. **Repository file** `.mosaic/change-story.json` at the root of the code repository being reviewed
   (`git rev-parse --show-toplevel`). Commit it to share the settings with a team, or add `.mosaic/` to
   `.git/info/exclude` to keep it personal.
3. **User file** `~/.config/mosaic/change-story.json` (on every OS, `~` being the home folder).

Read them with your file tools; a missing file is not an error. A file that isn't valid JSON: tell the user
and carry on with the other sources.

## Keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `featuresRoot` | vault folder | none (whole vault) | Folder that holds one folder per feature, e.g. `Projects/Mosaic/Features`. The search for the feature folder starts here, and new feature folders are created here. |
| `folder` | vault folder | none | A fixed feature folder for every story of this repository. Repository file only (ignored in the user file): for a repository that is one feature or project; otherwise prefer `featuresRoot`. |
| `storiesFolder` | folder name | `Change stories` | Subfolder of the feature folder that holds the stories. |
| `createMissing` | boolean | `false` | Create the feature folder without asking when none matches. |
| `prComment` | `"ask"` or `"never"` | `"ask"` | `"ask"`: post to the pull request only when the user asks or passes `--pr`. `"never"`: refuse to post, even when asked (say so). There is no automatic posting. |
| `screenshots` | `"light"` or `"dark"` | `"light"` | Theme of the canvas PNGs posted to a pull request. |

Vault folders are vault-relative, with `/`, without a leading or trailing slash.

## Example

`.mosaic/change-story.json` in a repository:

```json
{
  "featuresRoot": "Work/Shop app/Features",
  "storiesFolder": "Change stories",
  "createMissing": true,
  "prComment": "ask",
  "screenshots": "dark"
}
```

`~/.config/mosaic/change-story.json`, personal defaults for every repository:

```json
{
  "featuresRoot": "Features",
  "screenshots": "light"
}
```

## Saving an answer

When the user answered a location question (which folder, or a new one), offer once:
"Save `<parent folder>` as the features root for this repository / for all repositories?". On yes, read the
chosen file (create it and its folder if missing), change only that key, keep the others, and write it back
as 2-space-indented JSON.

- `featuresRoot` (the parent of the chosen feature folder) may go in either file: the repository file for
  "this repository", the user file for "all repositories".
- `folder` (every story of this repository in that one feature folder) goes **only in the repository
  file**, never in the user file, where it would send every repository's stories to one feature. Offer it
  only when the user says the repository is a single feature or project.
