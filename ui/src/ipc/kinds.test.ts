import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { isMediaKind, isTextKind, kindOf, MEDIA, mediaType } from "./kinds";

test("the media table is mosaic-core's, entry for entry", () => {
  const rust = readFileSync(resolve(import.meta.dirname, "../../../crates/mosaic-core/src/kind.rs"), "utf8");
  const table = rust.slice(rust.indexOf("pub const MEDIA"), rust.indexOf("];", rust.indexOf("pub const MEDIA")));
  const core = Object.fromEntries(
    [...table.matchAll(/\("(\w+)", FileKind::(Audio|Video), "([^"]+)"\)/g)].map(([, ext, kind, mime]) => [
      ext,
      [kind.toLowerCase(), mime],
    ]),
  );
  expect(Object.keys(core).length).toBeGreaterThan(10);
  expect(MEDIA).toEqual(core);
});

test("audio and video are recognised by extension and are not text", () => {
  expect(kindOf("Recordings/Voice memo.M4A")).toBe("audio");
  expect(kindOf("clip.mov")).toBe("video");
  expect(kindOf("film.mkv")).toBe("other");
  expect(mediaType("a/b/Song.FLAC")).toBe("audio/flac");
  expect(mediaType("folder.mp4/readme")).toBeNull();
  expect(isMediaKind("video") && isMediaKind("audio")).toBe(true);
  expect(isMediaKind("image")).toBe(false);
  expect(isTextKind("audio") || isTextKind("video")).toBe(false);
});
