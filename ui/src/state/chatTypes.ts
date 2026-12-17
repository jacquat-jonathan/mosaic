// What a chat shows, item by item. Its own module so transcript.ts, which builds the items, and
// chat.ts, which stores them, share the type without importing each other.

export type ChatItem =
  | {
      kind: "user";
      text: string;
      agent: string | null;
      context: string[];
      selection: { path: string; text: string } | null;
      model: string | null;
    }
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      id: string;
      summary: string;
      path: string | null;
      writes: boolean;
      error: string | null;
      review: number | null;
      done: boolean;
    }
  | { kind: "error"; text: string };
