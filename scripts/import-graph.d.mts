// Types for import-graph.mjs, which ui/src/importGraph.test.ts imports.
export function runtimeImports(text: string): string[];
export function importGraph(root: string): Map<string, Set<string>>;
export function reachable(graph: Map<string, Set<string>>, start: string): Set<string>;
export function cycles(graph: Map<string, Set<string>>): string[][];
export function isTypeOnly(text: string): boolean;
