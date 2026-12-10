import { expect, test } from "@playwright/test";
import { openMockVault } from "./mock-vault";

test("switching files keeps the sidebar collapsed until explicitly revealed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await openMockVault(page);
  await page.getByRole("treeitem", { name: /^Welcome/ }).click({ modifiers: ["Alt"] });
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ modifiers: ["Alt"] });
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();

  const welcome = page.getByRole("tab", { name: "Welcome Close tab", exact: true });
  await welcome.click();
  await expect(welcome).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: "Show sidebar", exact: true })).toBeVisible();
  await expect(page.locator(".sidebar")).toHaveCount(0);

  await page.keyboard.press("Meta+o");
  const switcher = page.getByRole("combobox", { name: "Find or create a note", exact: true });
  await switcher.fill("Ideas");
  await switcher.press("Enter");
  await expect(page.getByRole("tab", { name: "Ideas Close tab", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".sidebar")).toHaveCount(0);

  await page.keyboard.press("Meta+p");
  await page.getByPlaceholder("Type a command…").fill("Reveal current file in the file tree");
  await page.getByRole("option", { name: "Reveal current file in the file tree", exact: true }).click();
  await expect(page.getByRole("treeitem", { name: /^Ideas/ })).toHaveAttribute("aria-selected", "true");
});

test("switching files preserves the selected Find sidebar view", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await openMockVault(page);
  await page.getByRole("treeitem", { name: /^Welcome/ }).click({ modifiers: ["Alt"] });
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ modifiers: ["Alt"] });
  const find = page.getByRole("tab", { name: "Find", exact: true });
  await find.click();
  const tags = page
    .getByRole("navigation", { name: "Find views", exact: true })
    .getByRole("button", { name: "Tags", exact: true });
  await tags.click();

  await page.getByRole("tab", { name: "Welcome Close tab", exact: true }).click();
  await expect(find).toHaveAttribute("aria-selected", "true");
  await expect(tags).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await page.getByRole("tab", { name: "Ideas Close tab", exact: true }).click();
  await expect(find).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".sidebar")).toHaveCount(0);
});

test("window strip follows themes, retains native drag regions and fits narrow windows", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const strip = page.getByRole("banner", { name: "Window title", exact: true });
  for (const theme of ["Light", "Dark", "System"] as const) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("radiogroup", { name: "Theme", exact: true })
      .getByRole("radio", { name: theme, exact: true })
      .check();
    await expect(strip).toHaveCSS("font-size", "13px");
    await expect(strip).toHaveCSS("background-color", theme === "Light" ? "rgb(246, 246, 248)" : "rgb(24, 25, 29)");
    await expect(strip.locator(".window-version")).toHaveCSS("font-size", "12.5px");
    await expect(strip).toHaveAttribute("data-tauri-drag-region", "true");
    await expect(strip.locator("[data-tauri-drag-region]")).toHaveCount(2);
    await expect(strip).toContainText("Mosaic — Mock vault");
    if (theme !== "System")
      await page.screenshot({ path: testInfo.outputPath(`window-strip-${theme.toLowerCase()}.png`) });
  }
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  for (const width of [720, 480, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() => strip.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(1);
    await expect(strip.locator(".window-version")).toBeInViewport();
  }
  await page.screenshot({ path: testInfo.outputPath("window-strip-narrow.png") });
  await expect(page.locator(".settings-workspace")).not.toHaveClass(/mosaic-ds/);
});

test("feedback button pinned to the bottom of the destination rail opens a prefilled GitHub issue", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { opened: string[] }).opened = [];
    window.open = (url) => {
      (window as unknown as { opened: string[] }).opened.push(String(url));
      return null;
    };
  });
  // Not in the window strip: that only holds the update badge, which the mock's update check can show at any time.
  const strip = page.getByRole("banner", { name: "Window title", exact: true });
  await expect(strip.getByRole("button", { name: "Send feedback", exact: true })).toHaveCount(0);
  const rail = page.getByRole("navigation", { name: "Destinations", exact: true });
  const button = rail.getByRole("button", { name: "Send feedback", exact: true });
  const settings = rail.getByRole("button", { name: "Settings", exact: true });
  // At the bottom of the rail, well below Settings, with the rail's divider above it.
  const [buttonBox, railBox, settingsBox] = await Promise.all([
    button.boundingBox(),
    rail.boundingBox(),
    settings.boundingBox(),
  ]);
  expect(railBox!.y + railBox!.height - (buttonBox!.y + buttonBox!.height)).toBeLessThanOrEqual(16);
  expect(buttonBox!.y - (settingsBox!.y + settingsBox!.height)).toBeGreaterThan(200);
  expect(await button.evaluate((element) => getComputedStyle(element, "::before").height)).toBe("1px");
  // Still there with the sidebar hidden.
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await expect(button).toBeInViewport();
  // In a short window it stays clear of Settings, with room for its divider.
  await page.setViewportSize({ width: 1280, height: 320 });
  const [shortButton, shortSettings] = await Promise.all([button.boundingBox(), settings.boundingBox()]);
  expect(shortButton!.y - (shortSettings!.y + shortSettings!.height)).toBeGreaterThanOrEqual(8);
  await page.setViewportSize({ width: 1280, height: 800 });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Send feedback", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Title")).toBeFocused();
  // Bug/Idea is sized to its two options, like the theme setting, not stretched across the dialog.
  const kinds = dialog.getByRole("radiogroup", { name: "Feedback type", exact: true });
  const options = await kinds
    .locator("label")
    .evaluateAll((labels) => labels.reduce((sum, label) => sum + label.getBoundingClientRect().width, 0));
  const group = await kinds.evaluate((element) => {
    const style = getComputedStyle(element);
    const chrome =
      Number.parseFloat(style.paddingLeft) +
      Number.parseFloat(style.paddingRight) +
      Number.parseFloat(style.borderLeftWidth) +
      Number.parseFloat(style.borderRightWidth);
    return element.getBoundingClientRect().width - chrome;
  });
  expect(Math.abs(group - options)).toBeLessThanOrEqual(1);
  await dialog.getByRole("radio", { name: "Idea", exact: true }).check({ force: true });
  await dialog.getByLabel("Title").fill("Board view");
  await dialog.getByLabel("Message").fill("Columns & cards");
  await dialog.getByRole("button", { name: "Open in GitHub", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
  const [url] = await page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  const query = new URL(url).searchParams;
  expect(url).toMatch(/^https:\/\/github\.com\/jacquat-jonathan\/mosaic\/issues\/new\?/);
  expect(query.get("labels")).toBe("enhancement");
  expect(query.get("title")).toBe("Board view");
  expect(query.get("body")).toContain("Columns & cards");
  expect(query.get("body")).toContain("- Mosaic: v0.1.0");
});

test("destination rail preserves keyboard activation sidebar toggling and accessible attention counts", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Destinations", exact: true });
  const files = nav.getByRole("tab", { name: "Files", exact: true });
  const find = nav.getByRole("tab", { name: "Find", exact: true });
  const ai = nav.getByRole("tab", { name: "AI", exact: true });
  await expect(ai.locator(".destination-attention")).toHaveCount(0);
  await files.press("End");
  await expect(ai).toBeFocused();
  await expect(ai).toHaveAttribute("aria-selected", "true");
  await ai.press("ArrowUp");
  await expect(find).toBeFocused();
  await expect(page.getByLabel("Search notes", { exact: true })).toBeVisible();
  await find.press("Home");
  await expect(files).toBeFocused();
  await expect(files).toHaveCSS("outline-style", "solid");
  await files.click();
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await files.click();
  await expect(page.getByRole("tree")).toBeVisible();
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose(path: string, content: string): number } }).mosaicMock.propose(
      "Welcome.md",
      "Proposed update",
    ),
  );
  await expect(ai).toHaveAccessibleDescription("1 pending review");
  await expect(ai.locator(".destination-attention")).toHaveText("1");
  const settings = nav.getByRole("button", { name: "Settings", exact: true });
  await expect(settings).toHaveAttribute("title", /Settings \(.+\)/);
  await settings.click();
  await expect(settings).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
});

test("destination rail follows themes and remains reachable at maximum scale", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Destinations", exact: true });
  for (const theme of ["Light", "Dark", "System"] as const) {
    await nav.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("radiogroup", { name: "Theme", exact: true })
      .getByRole("radio", { name: theme, exact: true })
      .check();
    await expect(nav).toHaveCSS("font-size", "14px");
    await expect(nav).toHaveCSS("background-color", theme === "Light" ? "rgb(246, 246, 248)" : "rgb(24, 25, 29)");
    await expect(nav.getByRole("tab", { name: "Files", exact: true })).toHaveCSS(
      "color",
      theme === "Light" ? "rgb(29, 31, 38)" : "rgb(228, 229, 234)",
    );
    if (theme !== "System")
      await page.screenshot({ path: testInfo.outputPath(`destination-rail-${theme.toLowerCase()}.png`) });
  }
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  for (const width of [720, 480, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(nav.getByRole("tab", { name: "Files", exact: true })).toBeInViewport();
    await expect(nav.getByRole("button", { name: "Settings", exact: true })).toBeInViewport();
    await expect(nav.getByRole("button", { name: "Send feedback", exact: true })).toBeInViewport();
    await expect
      .poll(() => nav.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(1);
  }
  await page.screenshot({ path: testInfo.outputPath("destination-rail-narrow.png") });
  await expect(page.locator(".settings-workspace")).not.toHaveClass(/mosaic-ds/);
});

test("sidebar navigation returns vault-menu focus and preserves Find and AI selection", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const header = page.getByRole("group", { name: "Vault navigation", exact: true });
  const vault = header.getByRole("button", { name: "Mock vault", exact: true });
  await vault.click();
  await expect(page.getByRole("menuitem", { name: /Open folder as vault/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(vault).toBeFocused();
  await page.getByRole("tab", { name: "Find", exact: true }).click();
  const find = page.getByRole("navigation", { name: "Find views", exact: true });
  await expect(find.getByRole("button", { name: "Search", exact: true })).toHaveAttribute("aria-pressed", "true");
  await find.getByRole("button", { name: "Tags", exact: true }).click();
  await expect(find.getByRole("button", { name: "Tags", exact: true })).toHaveAttribute("aria-pressed", "true");
  const board = page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Board", exact: true });
  await board.click();
  await expect(board).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  const sections = page.getByRole("radiogroup", { name: "AI sidebar section", exact: true });
  await sections.getByRole("radio", { name: "Chats", exact: true }).press("ArrowRight");
  await expect(sections.getByRole("radio", { name: "Automations", exact: true })).toBeChecked();
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
  await expect(
    page
      .getByRole("navigation", { name: "AI views", exact: true })
      .getByRole("button", { name: "Workflows", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await header.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await expect(header).toHaveCount(0);
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await expect(sections.getByRole("radio", { name: "Automations", exact: true })).toBeChecked();
});

test("sidebar resizing respects scale, persists width and fits narrow windows", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const resize = page.getByRole("separator", { name: "Resize sidebar", exact: true });
  await resize.press("Home");
  await expect(resize).toHaveAttribute("aria-valuenow", "180");
  await resize.press("ArrowRight");
  await expect(resize).toHaveAttribute("aria-valuenow", "190");
  await resize.press("Enter");
  await expect(resize).toHaveAttribute("aria-valuenow", "260");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await page.getByLabel("Interface density", { exact: true }).selectOption("compact");
  const header = page.getByRole("group", { name: "Vault navigation", exact: true });
  for (const theme of ["Light", "Dark", "System"] as const) {
    await page
      .getByRole("radiogroup", { name: "Theme", exact: true })
      .getByRole("radio", { name: theme, exact: true })
      .check();
    await expect(header).toHaveCSS("font-size", "14px");
    await expect(header).toHaveCSS("background-color", theme === "Light" ? "rgb(246, 246, 248)" : "rgb(24, 25, 29)");
    if (theme !== "System") await page.screenshot({ path: testInfo.outputPath(`sidebar-${theme.toLowerCase()}.png`) });
  }
  const bounds = await resize.boundingBox();
  if (!bounds) throw new Error("Missing resize handle");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 120);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 52, bounds.y + 120);
  await page.mouse.up();
  await expect(resize).toHaveAttribute("aria-valuenow", "300");
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("mosaic:ui") ?? "{}").sidebarWidth))
    .toBe(300);
  await expect(page.getByRole("tree")).toHaveCSS("font-size", "14px");
  await page.setViewportSize({ width: 320, height: 900 });
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(header.getByRole("button", { name: "Hide sidebar", exact: true })).toBeInViewport();
  await expect
    .poll(() => page.locator(".sidebar").evaluate((element) => element.getBoundingClientRect().right))
    .toBeLessThanOrEqual(321);
  await page.screenshot({ path: testInfo.outputPath("sidebar-narrow.png") });
});

test("the left bar can be rearranged by dragging, from its menu and in Settings, and is remembered", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Destinations", exact: true });
  const order = () =>
    nav.locator("[data-rail-item]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-rail-item")));
  await expect.poll(order).toEqual(["notes", "find", "ai", "board", "todo", "calendar", "graph", "notifications"]);
  // Drag the graph view above the Board.
  await nav
    .getByRole("button", { name: "Graph view", exact: true })
    .dragTo(nav.getByRole("button", { name: "Board", exact: true }), {
      targetPosition: { x: 10, y: 2 },
    });
  await expect.poll(order).toEqual(["notes", "find", "ai", "graph", "board", "todo", "calendar", "notifications"]);
  // Right-click hides an item.
  await nav.getByRole("button", { name: "Calendar", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Hide Calendar" }).click();
  await expect(nav.getByRole("button", { name: "Calendar", exact: true })).toHaveCount(0);
  // Settings › Workspace lists every item with its switch and brings it back.
  await nav.getByRole("button", { name: "Board", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Customize left bar…" }).click();
  const leftBar = page.getByRole("region", { name: "Left bar", exact: true });
  await expect(leftBar.getByRole("switch", { name: "Show Calendar", exact: true })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await leftBar.getByRole("switch", { name: "Show Calendar", exact: true }).click();
  await leftBar.getByRole("button", { name: "Move To-do list up", exact: true }).click();
  await expect.poll(order).toEqual(["notes", "find", "ai", "graph", "todo", "board", "calendar", "notifications"]);
  // The arrangement survives a reload.
  await page.reload();
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await expect.poll(order).toEqual(["notes", "find", "ai", "graph", "todo", "board", "calendar", "notifications"]);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Workspace", exact: true })
    .click();
  await page.getByRole("button", { name: "Reset left bar", exact: true }).click();
  await expect.poll(order).toEqual(["notes", "find", "ai", "board", "todo", "calendar", "graph", "notifications"]);
});
