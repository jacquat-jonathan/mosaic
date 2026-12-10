# Posting a story to a pull request

Only when the user asked in this conversation or passed `--pr`, and never when the settings say
`"prComment": "never"`. One comment per pull request, updated on every re-run. The comment is **text and
Mermaid only**: no images, nothing pushed to the repository.

## 1. The pull request

`gh pr view --json number,url` in the code repository. No PR for the branch: ask for its number, or stop
and say the story is in the vault only. `gh` missing or not logged in: see step 4. Keep the pull request's
`url`: it goes in the story's `pr` field.

## 2. The canvases as Mermaid

GitHub renders ` ```mermaid ` blocks, so redraw each canvas as a small flowchart when it is practical (up to
~12 nodes; otherwise skip it and keep only the vault line). Each block is followed by the line
`Full canvas in the Mosaic vault: <story folder>/<Name>.canvas` (hovering a card there lights its flows).

**Architecture → `flowchart LR`.** One node per card except the title and the legend; the label is the
card's first line (its name). Storage cards are `[("…")]`. Edges keep their labels. Colour with classes:

```mermaid
flowchart LR
  classDef added fill:#e3f4ea,stroke:#30a46c
  classDef changed fill:#feeadd,stroke:#f76b15
  classDef removed fill:#fbe5e6,stroke:#e5484d,stroke-dasharray:5 5
  button["Board button · ⌘3"]:::changed -->|"showBoard()"| ui["ui.ts"]:::changed
  ui -->|"sidebar: board"| sidebar["BoardSidebar"]:::added
  sidebar -->|"apply view"| store["boardViews.ts"]:::added
  store -->|filters| board["BoardView.tsx"]:::changed
  board -->|"save view"| store
  store <-->|"save / load"| storage[("localStorage")]:::added
  planner[("Planner epics")] -->|"epic title cached"| store
  gone["Filter state in BoardView"]:::removed
```

Unchanged context gets no class. Say the legend in one line under it: green added, orange changed, red
dashed removed, no colour unchanged.

**Steps → `flowchart TD`**, the steps in order (top to bottom stays readable at comment width), each dead
end as a dashed node joined by dotted edges:

```mermaid
flowchart TD
  classDef decision fill:#f1e8fa,stroke:#8e4ec6
  classDef deadend fill:#f0f1f3,stroke:#8a8f9c,stroke-dasharray:5 5
  s1["1 · Plan"] --> s2["2 · Explore"] --> s3["3 · Decide D1: localStorage per vault"]:::decision
  s3 --> s4["4 · Decide D2: filters in a shared store"]:::decision
  s3 -.->|tried| dead["Dead end: filters sent by events"]:::deadend
  dead -.->|"dropped: the sidebar can render without the Board"| s4
  s4 --> s5["5 · Edit store"] --> s6["6 · Edit sidebar and button"] --> s7["7 · Edit BoardView"] --> s8["8 · Test"]
```

Put a dead end's reason on its `dropped` edge. Mermaid pitfalls: quote labels with punctuation (`["…"]`),
no `<` or `>` in labels, no `end` as a node id.

## 3. The comment

Write the body to a temporary file. It must start with the marker line `<!-- change-story -->` (that is
how a re-run finds it) and stay under 60 000 characters (GitHub's limit is 65 536; shorten the Mermaid or
the file list first).

````markdown
<!-- change-story -->
## Change story: <Title>

**The ask:** <one line>

<Outcome bullets>

### Architecture

<the Architecture flowchart, as in step 2>

Green added, orange changed, red dashed removed, no colour unchanged.
Full canvas in the Mosaic vault: `<story folder>/Architecture.canvas` (hover a card to light its flows: <flow names>).

### Decisions

- **D1 <decision>.** <why>. Rejected: <alternative> (<why not>).
- **D2 …**

### Steps

<the Steps flowchart, as in step 2>

Full canvas in the Mosaic vault: `<story folder>/Steps.canvas`.

### Flows

<Mermaid blocks from the story's Flows section, as they are>

### Risks and not done

<bullets>

### Test evidence

<the table from the story>

<details><summary>Files changed (<n>)</summary>

<the grouped list from the story>

</details>

---
Full story in the Mosaic vault: `<story folder>/Story.md`. Questions go in its Questions section as `- [ ] Q: …`.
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

## 4. Other hosts (GitLab, Bitbucket, Gerrit…) or no `gh`

Don't call their APIs. Write the same body to a local file outside the vault,
`${TMPDIR:-/tmp}/change-story/<story folder name>/PR-comment.md`, or, if the user prefers it in the vault,
into the story folder with the MCP `create_file` (`edit_file` on a re-run). Tell the user its full path and
to paste it into the review (most hosts render Mermaid blocks). Set `pr` to the review's URL if you know it;
leave `pr_comment` empty.
