# Posting a story to a pull request

Only when the user asked in this conversation or passed `--pr`, and never when the settings say
`"prComment": "never"`. One comment per pull request, updated on every re-run.

## 1. The pull request

`gh pr view --json number,url,headRefName` in the code repository. No PR for the branch: ask for its
number, or stop and say the story is in the vault only. `gh` missing or not logged in: write the comment to
`PR-comment.md` (step 5) instead.

## 2. Canvas pictures

Find the `mosaic` CLI: `command -v mosaic`, else `/Applications/Mosaic.app/Contents/MacOS/mosaic` (macOS
app), else the command that `claude mcp get mosaic` shows. It works on the vault open in Mosaic, the same
one the MCP server uses; if that registration pins `--vault "<folder>"`, pass the same `--vault`.

```sh
out="$(mktemp -d)"
"$MOSAIC" render "<story folder>/Architecture.canvas" -o "$out/<head>-architecture.png"   # add --dark for "screenshots": "dark"
"$MOSAIC" render "<story folder>/Steps.canvas" -o "$out/<head>-steps.png"
```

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
Post the comment without pictures and save the PNGs next to the story: render them straight into the vault
folder when you know its absolute path (`$MOSAIC_VAULT`, or the `--vault` of the registration):
`-o "<vault>/<story folder>/Architecture.png"`; otherwise add them with the MCP `import_file` tool
(`path`: `<story folder>/Architecture.png`, `data`: the base64 of the file, `base64 < file | tr -d '\n'`).
Say where they are.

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

Green added, orange changed, red dashed removed, grey unchanged. Flows: <flow names>.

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

Create or update it (`{owner}/{repo}` is filled in by `gh` from the current repository):

```sh
id="$(gh api "repos/{owner}/{repo}/issues/<pr>/comments" --paginate \
  --jq '.[] | select(.body | startswith("<!-- change-story -->")) | .id' | head -n1)"
if [ -n "$id" ]; then
  gh api -X PATCH "repos/{owner}/{repo}/issues/comments/$id" -F "body=@$body_file" --jq .html_url
else
  gh pr comment <pr> --body-file "$body_file"
fi
```

Then set the story's `pr` field to the pull request URL if it was empty, and give the user the comment URL.

## 5. Other hosts (GitLab, Bitbucket, Gerrit…) or no `gh`

Don't call their APIs. Save the pictures next to the story (as in step 3's fallback), write the same body
without the two image lines to `<story folder>/PR-comment.md` with `create_file` (or `edit_file` on a
re-run), and tell the user to paste it into the review and drop the two PNGs into the comment box (most
hosts upload images that way and render Mermaid blocks).
