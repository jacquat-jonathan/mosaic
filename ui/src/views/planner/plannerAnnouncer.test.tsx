// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { announce, PLANNER_ANNOUNCER_ID, usePlannerAnnouncer } from "./plannerAnnouncer";

const region = () => document.getElementById(PLANNER_ANNOUNCER_ID);
const View = () => {
  usePlannerAnnouncer();
  return null;
};

afterEach(() => {
  cleanup();
  region()?.remove();
});

describe("the planner's live region", () => {
  it("is one polite status on the page that holds what was last said", () => {
    announce("Design review moved to Thursday.");
    announce("Card moved to In progress.");
    expect(document.querySelectorAll(`#${PLANNER_ANNOUNCER_ID}`)).toHaveLength(1);
    expect(region()?.parentElement).toBe(document.body);
    expect(region()?.getAttribute("role")).toBe("status");
    expect(region()?.getAttribute("aria-live")).toBe("polite");
    expect(region()?.getAttribute("aria-atomic")).toBe("true");
    expect(region()?.textContent).toBe("Card moved to In progress.");
  });

  it("changes its text when the same words are said again, so they are spoken again", () => {
    announce("Can't move: read-only.");
    const first = region()?.textContent;
    announce("Can't move: read-only.");
    const second = region()?.textContent;
    expect(second).not.toBe(first);
    expect(second?.trim()).toBe("Can't move: read-only.");
    announce("Can't move: read-only.");
    expect(region()?.textContent).toBe(first);
  });

  it("is there while a view that announces is open, and gone once the last one closes", () => {
    expect(region()).toBeNull();
    const calendar = render(<View />),
      board = render(<View />);
    expect(region()).not.toBeNull();
    calendar.unmount();
    expect(region()).not.toBeNull();
    board.unmount();
    expect(region()).toBeNull();
  });
});
