// The sample vault the mock starts with in the browser.

import { M } from "./state";
import { files, addParents } from "./files";
import { track } from "./history";
import { mockDay } from "./days";

export function seed() {
  const now = Date.now();
  const add = (p: string, c: string) => files.set(p, { content: c, mtime: now });
  add(
    "Welcome.md",
    [
      "---",
      "tags: [intro, mosaic]",
      "status: draft",
      "---",
      "# Welcome to Mosaic",
      "",
      "This is a **mock vault** with *live preview*, ~~old~~ ==highlighted== and `inline code`.",
      "",
      "## Links",
      "- Wikilink to [[Ideas]], with alias [[Ideas|my ideas]], heading [[Ideas#Later]]",
      "- Missing: [[Not yet written]]",
      "- External: [Tauri](https://tauri.app) and a #tag/nested",
      "- [ ] open task",
      "- [x] done task",
      "",
      "> A quote that spans",
      "> two lines.",
      "",
      "Inline math $E = mc^2$ and a block:",
      "",
      "$$",
      "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
      "$$",
      "",
      "| Name | Value |",
      "|:-----|------:|",
      "| alpha | 1 |",
      "| beta | 2 |",
      "",
      "```mermaid",
      "graph LR",
      "  A[Human] --> C((Vault))",
      "  B[AI] --> C",
      "```",
      "",
      "A diagram from the vault, embedded:",
      "",
      "![[Diagram.canvas]]",
      "",
      "```ts",
      "const answer: number = 42;",
      "```",
      "",
      "---",
      "",
      "![[Ideas]]",
      "",
    ].join("\n"),
  );
  const ideas = "# Ideas\n\nBack to [[Welcome]].\n\n## Later\n\n- Graph view\n";
  const edited = ideas.replace("- Graph view", "- Graph view\n- File history (added by an agent)");
  add("Ideas.md", edited);
  // An agent's changes, to try File history and AI activity in the browser.
  track("Ideas.md", "before", ideas, { source: "agent", time: now - 3_600_000 });
  track("Ideas.md", "edited", edited, { source: "agent", actor: "claude-code", time: now - 3_500_000 });
  add("Agent notes.md", "# Agent notes\n\nWritten by an agent. The ideas list needs a review.\n");
  track("Agent notes.md", "created", "# Agent notes\n\nWritten by an agent. The ideas list needs a review.\n", {
    source: "agent",
    actor: "claude-code",
    time: now - 600_000,
  });
  add("Projects/Mosaic/Plan.md", "# Plan\n\n1. Build it\n");
  // Daily notes around today, for the calendar.
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return mockDay(d);
  };
  add(`Daily/${day(-1)}.md`, `# ${day(-1)}\n\n- [x] Standup\n- [>] Write the release notes\n- [-] Gym\n`);
  add(
    `Daily/${day(0)}.md`,
    `# ${day(0)}\n\n- [ ] Write the release notes\n    - [x] Outline\n    - [ ] Draft\n    - [ ] Proofread\n- [ ] Call Anna\n- [x] Inbox zero\n`,
  );
  add(
    "Agents/Weekly review.md",
    "---\ndescription: Sum up the week's tasks into Friday's daily note\nschedule: fri 17:00\non: created in Daily/\nmodel: sonnet\n---\nRead this week's daily notes and write a short summary.\n",
  );
  add(
    "Agents/Inbox triage.md",
    "---\ndescription: Sort meeting notes into their projects\n---\nMove each note in Inbox/ to its project folder.\n",
  );
  add(
    "Projects/Mosaic/Tasks.md",
    `# Tasks\n\n- [ ] Ship the calendar 📅 ${day(2)}\n- [ ] Overdue review 📅 ${day(-3)}\n`,
  );
  add("Projects/Data.csv", 'name,value,note\nalpha,1,"quoted, with comma"\nbeta,2,"multi\nline"\ngamma,3,\n');
  add(
    "Diagram.canvas",
    JSON.stringify(
      {
        // Every diagram shape and arrowhead, for trying the diagram tool in the browser.
        nodes: [
          { id: "s0", type: "text", x: 0, y: 0, width: 180, height: 100, text: "Rectangle", shape: "rectangle" },
          {
            id: "s1",
            type: "text",
            x: 260,
            y: 0,
            width: 180,
            height: 100,
            text: "Rounded rectangle",
            shape: "rounded",
          },
          { id: "s2", type: "text", x: 520, y: 0, width: 180, height: 70, text: "Pill", shape: "pill" },
          { id: "s3", type: "text", x: 780, y: 0, width: 180, height: 110, text: "Ellipse", shape: "ellipse" },
          {
            id: "s4",
            type: "text",
            x: 1040,
            y: 0,
            width: 180,
            height: 130,
            text: "Diamond",
            shape: "diamond",
            color: "3",
          },
          {
            id: "s5",
            type: "text",
            x: 0,
            y: 220,
            width: 200,
            height: 100,
            text: "Parallelogram",
            shape: "parallelogram",
          },
          { id: "s6", type: "text", x: 260, y: 220, width: 200, height: 100, text: "Hexagon", shape: "hexagon" },
          {
            id: "s7",
            type: "text",
            x: 520,
            y: 220,
            width: 150,
            height: 130,
            text: "Cylinder",
            shape: "cylinder",
            color: "5",
          },
          { id: "s8", type: "text", x: 780, y: 220, width: 180, height: 120, text: "Document", shape: "document" },
          {
            id: "s9",
            type: "text",
            x: 1040,
            y: 220,
            width: 200,
            height: 100,
            text: "Predefined process",
            shape: "process",
          },
          { id: "s10", type: "text", x: 0, y: 440, width: 200, height: 130, text: "Cloud", shape: "cloud" },
          {
            id: "s11",
            type: "text",
            x: 260,
            y: 440,
            width: 180,
            height: 140,
            text: "Note",
            shape: "note",
            border: "dashed",
          },
          { id: "s12", type: "text", x: 520, y: 440, width: 100, height: 140, text: "Actor", shape: "actor" },
        ],
        edges: [
          { id: "e1", fromNode: "s0", toNode: "s1", label: "arrow" },
          { id: "e2", fromNode: "s1", toNode: "s2", toEnd: "triangle", label: "inherits" },
          { id: "e3", fromNode: "s2", toNode: "s3", toEnd: "open", line: "dashed", label: "depends" },
          {
            id: "e4",
            fromNode: "s5",
            toNode: "s6",
            fromEnd: "diamond",
            toEnd: "none",
            fromLabel: "1",
            toLabel: "1..*",
          },
          { id: "e5", fromNode: "s6", toNode: "s7", fromEnd: "diamond-open", toEnd: "none", line: "dotted" },
          { id: "e6", fromNode: "s12", toNode: "s4", toEnd: "circle", color: "6" },
        ],
      },
      null,
      "\t",
    ),
  );
  add(
    "Board.canvas",
    JSON.stringify(
      {
        nodes: [
          { id: "g1", type: "group", x: -40, y: -60, width: 760, height: 360, label: "Mosaic", color: "5" },
          {
            id: "t1",
            type: "text",
            x: 0,
            y: 0,
            width: 260,
            height: 140,
            text: "# Humans\nWrite **Markdown** here and link [[Ideas]].",
            color: "4",
          },
          { id: "f1", type: "file", x: 400, y: 0, width: 280, height: 220, file: "Ideas.md" },
          { id: "l1", type: "link", x: 0, y: 380, width: 260, height: 70, url: "https://jsoncanvas.org" },
          {
            id: "t2",
            type: "text",
            x: 400,
            y: 380,
            width: 320,
            height: 280,
            text: "## Diagrams in cards\nEnergy: $E = mc^2$\n\n```mermaid\ngraph LR\n  Note --> Canvas --> Diagram\n```",
          },
        ],
        edges: [
          {
            id: "e1",
            fromNode: "t1",
            fromSide: "right",
            toNode: "f1",
            toSide: "left",
            label: "links to",
            keepMe: true,
          },
        ],
        customTopLevel: "preserved",
      },
      null,
      "\t",
    ),
  );
  add(
    "Charts/Sales.vl.json",
    JSON.stringify(
      {
        data: { url: "sales.csv" },
        mark: "line",
        encoding: { x: { field: "month", type: "ordinal", sort: null }, y: { field: "amount", type: "quantitative" } },
      },
      null,
      2,
    ),
  );
  add("Charts/sales.csv", "month,amount\nJan,12\nFeb,19\nMar,15\nApr,26\n");
  add(
    "Graph.dot",
    "digraph G {\n  rankdir=LR;\n  node [shape=box, style=rounded];\n  Human -> Vault; AI -> Vault; Vault -> Docs;\n}\n",
  );
  // Binary files are stored as data URLs in the mock.
  add(
    "Attachments/diagram.svg",
    "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMjAiIGhlaWdodD0iMTIwIj48cmVjdCB3aWR0aD0iMzIwIiBoZWlnaHQ9IjEyMCIgcng9IjE0IiBmaWxsPSIjNDA5Y2ZmIi8+PHRleHQgeD0iMTYwIiB5PSI3MCIgZm9udC1zaXplPSIyOCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZmlsbD0id2hpdGUiIGZvbnQtZmFtaWx5PSJzYW5zLXNlcmlmIj5kaWFncmFtLnN2ZzwvdGV4dD48L3N2Zz4=",
  );
  add(
    "Docs/sample.pdf",
    "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUiA1IDAgUl0gL0NvdW50IDIgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA0MjAgMzAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA4OCA+PgpzdHJlYW0KQlQgL0YxIDI0IFRmIDQwIDIwMCBUZCAoTW9zYWljIHNhbXBsZSBQREYpIFRqIEVUIEJUIC9GMSAxNCBUZiA0MCAxNjAgVGQgKFBhZ2Ugb25lKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA0MjAgMzAwXSAvQ29udGVudHMgNyAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgPj4gPj4gPj4KZW5kb2JqCjYgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iago3IDAgb2JqCjw8IC9MZW5ndGggNDIgPj4Kc3RyZWFtCkJUIC9GMSAyNCBUZiA0MCAyMDAgVGQgKFNlY29uZCBwYWdlKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCnhyZWYKMCA4CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMjEgMDAwMDAgbiAKMDAwMDAwMDI0NyAwMDAwMCBuIAowMDAwMDAwMzg1IDAwMDAwIG4gCjAwMDAwMDA1MTEgMDAwMDAgbiAKMDAwMDAwMDU4MSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDggL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjY3MwolJUVPRgo=",
  );
  add(
    "Docs/page.html",
    '<!doctype html><html><head><style>body{font-family:sans-serif;padding:20px} h1{color:#4078f2}</style></head><body><h1>HTML page</h1><p>Rendered in a <b>sandbox</b>.</p><img src="../Attachments/diagram.svg" width="200"><script>document.body.append("SCRIPT RAN")</script></body></html>',
  );
  add("Projects/notes.txt", "Plain text file.\nSecond line.");
  add("config.json", '{\n  "name": "mosaic",\n  "version": 1\n}\n');
  for (const p of files.keys()) addParents(p);
  // Shown only with "Show hidden files and folders"; .git and .mosaic never are.
  M.hiddenFiles.set(".claude/settings.json", '{\n  "permissions": { "allow": [] }\n}\n');
  M.hiddenFiles.set(".claude/commands/review.md", "# Review\n\nReview the current change.\n");
  M.hiddenFiles.set(".gitignore", "node_modules/\ndist/\n");
  M.hiddenFiles.set(".git/HEAD", "ref: refs/heads/main\n");
  M.hiddenFiles.set(".mosaic/vault.json", '{"id":"mock-vault"}');
}
