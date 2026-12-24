import { useEffect } from "react";
import { create } from "zustand";
import { dayStamp } from "../daily";
import { useVisibleInterval } from "./visible";

interface Planning {
  selectedDay: string;
  /** Starts a vault on today. */
  restore(): void;
  /** Moves the day on to today once the date has changed. */
  followToday(): void;
}
export const usePlanning = create<Planning>((set, get) => ({
  selectedDay: dayStamp(),
  restore: () => set({ selectedDay: dayStamp() }),
  followToday() {
    const today = dayStamp();
    if (get().selectedDay !== today) set({ selectedDay: today });
  },
}));

/** Keeps `selectedDay` on today while the app stays open overnight: checked every minute and when
 *  the window comes back. */
const follow = () => usePlanning.getState().followToday();

export function useFollowToday() {
  // Every minute while the window is visible, and at once when it is shown again.
  useVisibleInterval(follow, 60_000);
  useEffect(() => {
    window.addEventListener("focus", follow);
    return () => window.removeEventListener("focus", follow);
  }, []);
}
