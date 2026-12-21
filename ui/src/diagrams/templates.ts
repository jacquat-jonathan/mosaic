// Starter templates for New › Diagram. Each is a plain JSON Canvas file next to this one, so a
// template can be opened and edited in Mosaic itself.

import blank from "./templates/Blank.canvas?raw";
import flowchart from "./templates/Flowchart.canvas?raw";
import fourPlusOne from "./templates/4+1 views.canvas?raw";
import c4Context from "./templates/C4 context.canvas?raw";
import c4Container from "./templates/C4 container.canvas?raw";
import kanban from "./templates/Kanban.canvas?raw";
import mindMap from "./templates/Mind map.canvas?raw";
import retrospective from "./templates/Retrospective.canvas?raw";
import { msg, msgc, type MessageKey } from "../i18n";

export interface DiagramTemplate {
  id: string;
  /** Shown in the template pickers, through t(). */
  label: MessageKey;
  detail: MessageKey;
  /** Default file name, without `.canvas`. */
  stem: string;
  content: string;
}

export const DIAGRAM_TEMPLATES: DiagramTemplate[] = [
  {
    id: "blank",
    label: msgc("blank diagram template", "Blank"),
    detail: msg("An empty diagram"),
    stem: "Diagram",
    content: blank,
  },
  {
    id: "flowchart",
    label: msg("Flowchart"),
    detail: msg("Start, steps, a decision with yes/no branches"),
    stem: "Flowchart",
    content: flowchart,
  },
  {
    id: "4+1",
    label: msg("4+1 architecture views"),
    detail: msg("Logical, process, development and physical views, tied by scenarios"),
    stem: "Architecture views",
    content: fourPlusOne,
  },
  {
    id: "c4-context",
    label: msg("C4 system context"),
    detail: msg("A person, your system and the systems around it"),
    stem: "System context",
    content: c4Context,
  },
  {
    id: "c4-container",
    label: msg("C4 containers"),
    detail: msg("The apps and data stores inside your system"),
    stem: "Containers",
    content: c4Container,
  },
  {
    id: "mind-map",
    label: msg("Mind map"),
    detail: msg("A central topic with ideas around it (Tab adds a child, Enter a sibling)"),
    stem: "Mind map",
    content: mindMap,
  },
  {
    id: "retrospective",
    label: msg("Retrospective"),
    detail: msg("Went well, to improve and actions, with sticky notes"),
    stem: "Retrospective",
    content: retrospective,
  },
  {
    id: "kanban",
    label: msg("Kanban"),
    detail: msg("To do, in progress and done columns"),
    stem: "Kanban",
    content: kanban,
  },
  ...umlTemplates(),
];

/** The 14 UML diagram types, structural then behavioural, with the 4+1 view each usually serves. */
function umlTemplates(): DiagramTemplate[] {
  const files = import.meta.glob("./templates/uml/*.canvas", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  // The file stem (vault content) stays English; the label and detail are shown through t().
  const types: [name: string, label: MessageKey, detail: MessageKey][] = [
    ["Class", msg("UML class diagram"), msg("Structural · logical view")],
    ["Object", msg("UML object diagram"), msg("Structural · logical view")],
    ["Component", msg("UML component diagram"), msg("Structural · development view")],
    ["Deployment", msg("UML deployment diagram"), msg("Structural · physical view")],
    ["Package", msg("UML package diagram"), msg("Structural · development view")],
    ["Composite structure", msg("UML composite structure diagram"), msg("Structural · logical view")],
    ["Profile", msg("UML profile diagram"), msg("Structural · extends UML itself")],
    ["Use case", msg("UML use case diagram"), msg("Behavioural · scenarios (+1)")],
    ["Activity", msg("UML activity diagram"), msg("Behavioural · process view")],
    ["State machine", msg("UML state machine diagram"), msg("Behavioural · logical view")],
    ["Sequence", msg("UML sequence diagram"), msg("Behavioural · process view, scenarios")],
    ["Communication", msg("UML communication diagram"), msg("Behavioural · process view")],
    ["Interaction overview", msg("UML interaction overview diagram"), msg("Behavioural · process view")],
    ["Timing", msg("UML timing diagram"), msg("Behavioural · process view")],
  ];
  return types.map(([name, label, detail]) => ({
    id: `uml-${name.toLowerCase().replace(/ /g, "-")}`,
    label,
    detail,
    stem: `${name} diagram`,
    content: files[`./templates/uml/${name}.canvas`],
  }));
}
