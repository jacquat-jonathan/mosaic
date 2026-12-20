import { expect, test } from "vitest";
import { pastedImages, pastedMedia, pastedName } from "./paste";

test("pasted images get a dated name with the right extension", () => {
  const at = new Date(2026, 9, 2, 14, 30, 5);
  expect(pastedName({ type: "image/png" }, 0, at)).toBe("Pasted image 2026-10-02 143005.png");
  expect(pastedName({ type: "image/jpeg" }, 1, at)).toBe("Pasted image 2026-10-02 143005 2.jpg");
  expect(pastedName({ type: "image/svg+xml" }, 0, at)).toBe("Pasted image 2026-10-02 143005.svg");
});

test("pasted audio and video keep a type Mosaic plays", () => {
  const at = new Date(2026, 9, 2, 14, 30, 5);
  expect(pastedName({ type: "video/quicktime", name: "Screen Recording.MOV" }, 0, at)).toBe(
    "Pasted video 2026-10-02 143005.mov",
  );
  expect(pastedName({ type: "audio/x-m4a", name: "memo" }, 1, at)).toBe("Pasted audio 2026-10-02 143005 2.m4a");
  expect(pastedName({ type: "audio/mpeg" }, 0, at)).toBe("Pasted audio 2026-10-02 143005.mp3");
  expect(pastedName({ type: "video/webm" }, 0, at)).toBe("Pasted video 2026-10-02 143005.webm");
});

test("a note takes pasted images, audio and video; other files are left to the editor", () => {
  const file = (name: string, type: string) => new File(["x"], name, { type });
  const files = [file("a.png", "image/png"), file("b.txt", "text/plain"), file("c.wav", "audio/wav")];
  expect(pastedMedia({ files } as unknown as DataTransfer).map((f) => f.name)).toEqual(["a.png", "c.wav"]);
  expect(pastedImages({ files } as unknown as DataTransfer).map((f) => f.name)).toEqual(["a.png"]);
  expect(pastedMedia(null)).toEqual([]);
});
