// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { expect, test } from "vitest";
import { useFollowText } from "./cardText";

/** An open card: the text box, with each keystroke sent to the card's text as the editor does. */
function OpenCard({ text, onText }: { text: string; onText(t: string): void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useFollowText(ref, text);
  return <textarea ref={ref} defaultValue={text} onInput={(e) => onText(e.currentTarget.value)} />;
}

function Harness({ outside }: { outside: string | null }) {
  const [text, setText] = useState("Old");
  const shown = outside ?? text;
  return <OpenCard text={shown} onText={setText} />;
}

test("an open card that hasn't been typed in takes the text changed on disk", () => {
  const { container, rerender } = render(<Harness outside={null} />);
  const box = container.querySelector("textarea")!;
  expect(box.value).toBe("Old");
  rerender(<Harness outside="From the agent" />);
  expect(box.value).toBe("From the agent");
});

test("typing is never replaced by its own echo", () => {
  const { container } = render(<Harness outside={null} />);
  const box = container.querySelector("textarea")!;
  fireEvent.input(box, { target: { value: "Old and new" } });
  expect(box.value).toBe("Old and new");
});
