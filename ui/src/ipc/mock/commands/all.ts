// The command areas, which ../../mock.ts merges into `mockCommands`.

import { indexCommands } from "./index";
import { plannerCommands } from "./planner";
import { todosCommands } from "./todos";
import { eventsCommands } from "./events";
import { agentsCommands } from "./agents";
import { filesCommands } from "./files";
import { appCommands } from "./app";

export { indexCommands, plannerCommands, todosCommands, eventsCommands, agentsCommands, filesCommands, appCommands };

/** Every area's commands, in the order the mock spreads them. */
export const commandAreas = [
  indexCommands,
  plannerCommands,
  todosCommands,
  eventsCommands,
  agentsCommands,
  filesCommands,
  appCommands,
];
