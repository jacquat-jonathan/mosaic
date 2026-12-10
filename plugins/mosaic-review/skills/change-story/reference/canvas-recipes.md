# Canvas recipes

Both canvases are JSON Canvas 1.0 with Mosaic's diagram fields (`shape`, `border`, `flows`…). The full
format is in the vault guide (`vault_guide`, section "Canvases"); this page is the subset a change story
uses. Finished examples: [../examples/Architecture.canvas](../examples/Architecture.canvas) and
[../examples/Steps.canvas](../examples/Steps.canvas).

## Common rules

- At most ~12 cards per canvas, title and legend included. Bigger: split (`Architecture 2.canvas`, one per
  area) and link the parts from Story.md.
- Short labels: a bold name on the first line, then one or two short lines (`**boardViews.ts**\nnew zustand
  store\nfilters + saved views`). No code, no file contents. The PNG renderer drops Markdown and keeps the
  words, so the labels must read well as plain text. No `<…>` in labels: the app reads it as HTML and drops
  it (write `{vault root}`, not `<vault root>`).
- A grid: cards 240×120 (steps 220×120), columns 380 px apart (steps 280), rows 220 px apart. That leaves
  ~140 px between cards for arrowheads and edge labels. Cylinders 240×120 too.
- A title card at the top (plain text card, no `shape`): `## <Title>: architecture` and one line
  (`Base <base> → head <head>. Hover a card to light the flows through it.`), ~70 px high, as wide as the grid.
- A legend card (`"shape": "note"`), one colour per line in words.
- `id`s: short readable strings (`store`, `e3`) are fine; they must be unique in the file.
- After writing, `render` and look: no overlaps, every label inside its card, arrows the right way. Render
  again after each fix.

## Colours (both canvases)

JSON Canvas presets: `"1"` red, `"2"` orange, `"3"` yellow, `"4"` green, `"5"` cyan, `"6"` purple; grey is
`"#8a8f9c"`; no `color` is the neutral card colour.

| Architecture | colour | extra |
|---|---|---|
| added | `"4"` green | |
| changed | `"2"` orange | |
| removed | `"1"` red | `"border": "dashed"` |
| unchanged context | none | |

| Steps | colour | extra |
|---|---|---|
| plan, explore | `"5"` cyan | |
| decision | `"6"` purple | link to `D<n>` |
| edit | `"4"` green | |
| test, fix, review | `"2"` orange | |
| dead end | `"#8a8f9c"` grey | `"border": "dashed"`, one line "Dropped: why" |

## Architecture.canvas

Shows the modules and components the change touched, and the context needed to understand them, as the
code is after the change; the colours say what is new, changed or gone (that is the before → after).

- One card per module, component, store, service or file group. `"shape": "rounded"` for code,
  `"cylinder"` for storage (database, local storage, files), `"actor"` (100×140) for a person,
  `"cloud"` for an external service. A removed piece stays on the canvas in red, dashed, saying where its
  job went.
- Edges follow the data or the calls, with a 1–3 word `label` and explicit `fromSide`/`toSide`. Two edges
  between the same pair of cards run in opposite directions: give them `fromOffset`/`toOffset` (0.25 and
  0.75) so they don't overlap. A two-way link: `"fromEnd": "arrow"`.
- **Flows**: name each main path through the change (2 to 4 of them: "Save a view", "Apply a view") and put
  the name in the `flows` list of every edge along that path. In Mosaic, hovering a card lights every flow
  through it, end to end, and a flow picked under the canvas's More menu stays lit. An edge on two paths lists
  both names. Context edges (a removed card's "moved into") carry no flow. Name the flows in Story.md.
- Layout: entry points (UI, API, CLI) on the left or top, storage at the bottom or right; put the new core
  piece in the middle.

```json
{ "id": "store", "type": "text", "x": 760, "y": 220, "width": 240, "height": 120, "shape": "rounded", "color": "4",
  "text": "**boardViews.ts**\nnew zustand store\nfilters + saved views" },
{ "id": "e5", "fromNode": "board", "fromSide": "right", "toNode": "store", "toSide": "left",
  "label": "save view", "flows": ["Save a view"], "fromOffset": 0.25, "toOffset": 0.25 }
```

## Steps.canvas

The run as a left-to-right timeline: plan, explore, decide, edit, test, fix… One card per meaningful step
(group small edits), numbered (`**3 · Decide**`).

- The shipped path is one row (y = 0), cards 280 px apart, joined right → left by edges with
  `"flows": ["Shipped path"]`.
- A dead end goes in a second row (y = 220) under the step it branched from: an edge from that step's
  bottom to its top (`"label": "tried"`), and an edge from its top to the step that replaced it
  (`"label": "dropped"`), both `"line": "dashed"`, `"color": "#8a8f9c"`, `"flows": ["Dead end"]` (or a name
  per dead end). Its text ends with `Dropped: <one-line reason>`.
- Decision cards link to their heading in Story.md:
  `[[<story folder>/Story#D1 Views live in localStorage, per vault|D1]]`.
- The legend goes bottom-left, under the first steps.
- More than ~9 steps: merge neighbouring edits, or continue in `Steps 2.canvas`.
- Reconstructed from commits only (fresh session): one card per commit or group of commits, no dead ends
  you can't see, and say so in the title card.
