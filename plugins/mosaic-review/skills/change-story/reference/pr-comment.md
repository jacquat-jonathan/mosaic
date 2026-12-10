# Posting a story to a pull request

Only when the user asked in this conversation or passed `--pr`, and never when the settings say
`"prComment": "never"`. One comment per pull request, updated on every re-run.

## 1. The pull request

`gh pr view --json number,url,headRefName` in the code repository. No PR for the branch: ask for its
number, or stop and say the story is in the vault only. `gh` missing or not logged in: write the comment to
`PR-comment.md` (step 5) instead. Keep the pull request's `url`: it goes in the story's `pr` field.

## 2. Canvas pictures

Find the `mosaic` CLI: `command -v mosaic`, else `/Applications/Mosaic.app/Contents/MacOS/mosaic` (macOS
app), else the command that `claude mcp get mosaic` shows. It works on the vault open in Mosaic, the same
one the MCP server uses; if that registration pins `--vault "<folder>"`, pass the same `--vault`.

Render into a local folder **outside the vault**, named after the story folder, and keep that path to tell
the user:

```sh
out="${TMPDIR:-/tmp}/change-story/<story folder name, e.g. 2026-12-10 Saved board views>"
mkdir -p "$out"
"$MOSAIC" render "<story folder>/Architecture.canvas" -o "$out/<head>-architecture.png"   # add --dark for "screenshots": "dark"
"$MOSAIC" render "<story folder>/Steps.canvas" -o "$out/<head>-steps.png"
```

Never point `-o` into the vault: the CLI writes that file directly, past Mosaic's read-only, reviewed and
hidden folder rules and its file history. Only the MCP tools write into the vault.

Put the short head SHA in the file names so a re-run after new commits never shows a cached old picture.
Look at each PNG before posting. No CLI: skip the pictures (the MCP `render` tool shows you an image but
can't save it) and post the text and Mermaid only, saying the pictures are in the vault.

The renderer draws a static picture: flows don't light up and Markdown in labels becomes plain text. The
comment says so by linking readers to the canvases in Mosaic for the interactive view.

## 3. Publishing the pictures (GitHub)

GitHub has no API to attach images to a comment. The skill commits them to an orphan branch of the same
repository and links them:

```sh
bash "<this skill's folder>/scripts/publish-images.sh" <pr-number> "$out"/*.png
```

It adds the files under `<pr-number>/` on the branch `change-story-assets` (created on first use, with no
history shared with the code), pushes it, and prints one `name<TAB>url` line per image, with URLs like
`https://github.com/<owner>/<repo>/blob/change-story-assets/<pr>/<file>?raw=true`. It uses git plumbing
only: the user's working tree, index and current branch are untouched. Options: `--remote`, `--branch`.

These URLs show for everyone who can read the repository (private repositories included, for signed-in
members). Tell the user the branch exists the first time; they can delete it any time (the old comments
then lose their pictures).

**If the push is refused** (no push rights, protected-branch rules, offline): don't retry another way.
Post the comment without the two image lines, and tell the user the PNGs are in the local folder `$out`
(give the full path) so they can drag them into the comment themselves.

## 4. The comment

Write the body to a temporary file. It must start with the marker line `<!-- change-story -->` (that is
how a re-run finds it) and stay under 60 000 characters (GitHub's limit is 65 536; shorten the Mermaid or
the file list first).

````markdown
<!-- change-story -->
## Change story: <Title>

**The ask:** <one line>

<Outcome bullets>

### Architecture

![Architecture](<architecture url>)

Green added, orange changed, red dashed removed, no colour unchanged. Flows: <flow names>.

### Decisions

- **D1 <decision>.** <why>. Rejected: <alternative> (<why not>).
- **D2 …**

### Steps

![Steps](<steps url>)

<Mermaid blocks from the story's Flows section, as they are>

### Risks and not done

<bullets>

### Test evidence

<the table from the story>

<details><summary>Files changed (<n>)</summary>

<the grouped list from the story>

</details>

---
Full story in the Mosaic vault: `<story folder>/Story.md` (interactive canvases: hover a card to light its
flows). Questions go in its Questions section as `- [ ] Q: …`.
_Updated <date> for <head>. Written by the AI agent that made the change; review the code as well._
````

Create or update it. Only a comment **you** posted (same GitHub login) is updated: a teammate's change-story
comment is never edited, and a re-run of theirs doesn't touch yours. `{owner}/{repo}` is filled in by `gh`
from the current repository:

```sh
me="$(gh api user --jq .login)"
id="$(gh api "repos/{owner}/{repo}/issues/<pr>/comments" --paginate \
  --jq ".[] | select(.user.login == \"$me\" and (.body | startswith(\"<!-- change-story -->\"))) | .id" | head -n1)"
if [ -n "$id" ]; then
  gh api -X PATCH "repos/{owner}/{repo}/issues/comments/$id" -F "body=@$body_file" --jq .html_url
else
  gh pr comment <pr> --body-file "$body_file"    # prints the new comment's URL
fi
```

Then, with `patch_file` on `Story.md`: set `pr` to the **pull request URL** (from step 1) if it was empty, and
set `pr_comment` to the **comment URL** printed above (add the key after `pr` if it is missing). Give the
user the comment URL.

## 5. Other hosts (GitLab, Bitbucket, Gerrit…) or no `gh`

Don't call their APIs. Write the same body without the two image lines to `$out/PR-comment.md` in the
local folder of step 2 (or, since it is text, into the story folder with the MCP `create_file`, `edit_file`
on a re-run, if the user prefers it in the vault). Tell the user the full paths of the comment and the
PNGs, to paste the comment into the review and drop the PNGs into the comment box (most hosts upload images
that way and render Mermaid blocks). Set `pr` to the review's URL if you know it; leave `pr_comment` empty.
