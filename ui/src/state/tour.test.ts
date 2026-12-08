// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});
const load = () => import("./tour");

test("a new install opens the tour once", async () => {
  const tour = await load();
  tour.startTourOnFirstLaunch();
  expect(tour.useTour.getState().open).toBe(true);
  tour.closeTour();
  expect(localStorage.getItem("mosaic:tour")).toBe("seen");
  const again = await (vi.resetModules(), load());
  again.startTourOnFirstLaunch();
  expect(again.useTour.getState().open).toBe(false);
});

test("someone updating from an earlier version doesn't get the tour", async () => {
  localStorage.setItem("mosaic:settings", "{}");
  const tour = await load();
  tour.startTourOnFirstLaunch();
  expect(tour.useTour.getState().open).toBe(false);
  expect(localStorage.getItem("mosaic:tour")).toBe("seen");
});

test("the tour can be reopened later from the start", async () => {
  localStorage.setItem("mosaic:tour", "seen");
  const tour = await load();
  tour.useTour.setState({ step: 3 });
  tour.showTour();
  expect(tour.useTour.getState()).toMatchObject({ open: true, step: 0 });
});

test("reopening a vault from an earlier session counts as an earlier install", async () => {
  const tour = await load();
  tour.startTourOnFirstLaunch(true);
  expect(tour.useTour.getState().open).toBe(false);
  expect(localStorage.getItem("mosaic:tour")).toBe("seen");
});
