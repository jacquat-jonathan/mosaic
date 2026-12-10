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
- A grid: cards 240×120 (steps 220×120), columns 380 px apart (steps 320), rows 220 px apart (steps 420). That leaves
  ~140 px between architecture cards and 100 px between steps, for arrowheads and edge labels. Cylinders 240×120 too.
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
| unchanged context | none (legend: "no colour: unchanged") | never grey: grey means a dead end on Steps |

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

The run as a timeline: plan, explore, decide, edit, test, fix… One card per meaningful step (group small
edits), numbered (`**3 · Decide**`). A single long row shrinks every card when the canvas is fitted to the
screen, so the timeline **wraps in a snake of rows of at most 4 cards**:

- Row 1 (y = 0) runs left to right, row 2 (y = 420) right to left.
  Columns are 320 px apart (x = 0, 320, 640, 960); cards 220×120.
- Steps in a row are joined by edges from one card's side to the next (`right` → `left` in row 1,
  `left` → `right` in row 2). The last card of a row joins the first of the next straight down:
  `fromSide` `bottom` → `toSide` `top`, both offsets `0.8` at the right end (`0.2` at the left end). All of
  them carry `"flows": ["Shipped path"]`. (Don't join rows around the outside with `right` → `right`: the
  curve leaves the picture.)
- The title card says how to read it: "row 1 left to right, then row 2 right to left".
- A dead end goes under the step it branched from, about 260×130: in the gap between the rows (y = 200)
  for a row 1 step, below row 2 (y = 620) for a row 2 step. An edge from that step's `bottom` to the dead
  end's `top` (`"label": "tried"`), and one from the dead
  end's `top` to the `bottom` of the step that replaced it (`"label": "dropped"`), both `"line": "dashed"`,
  `"color": "#8a8f9c"`, `"flows": ["Dead end"]` (or a name per dead end). Use `fromOffset`/`toOffset` so
  they don't meet the row joint. Its text ends with `Dropped: <one-line reason>`.
- Decision cards link to their heading in Story.md:
  `[[<story folder>/Story#D1 Views live in localStorage, per vault|D1]]`.
- The legend goes in the gap under the first card of row 1 (x = 0, y = 200).
- At most 2 rows (8 steps) per canvas, which keeps it near 12 cards with the title, legend and dead ends;
  more: merge neighbouring edits, or continue in `Steps 2.canvas` (its row 1 again left to right).
- Reconstructed from commits only (fresh session): one card per commit or group of commits, no dead ends
  you can't see, and say so in the title card.
