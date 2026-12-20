// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { englishOf, install, interpolate, msg, msgc, t, tagsOf, tc, tn, tx, type MessageKey } from "./index";
import { mark, pseudoText, translate as pseudo } from "./pseudo";

afterEach(() => install({ language: "en" }));

test("English is the key: plain text, context and module-level labels come back as written", () => {
  expect(t("Close tab")).toBe("Close tab");
  expect(tc("menu", "New Note")).toBe("New Note");
  const label: MessageKey = msg("New note");
  const menu = msgc("menu", "New Note");
  expect(t(label)).toBe("New note");
  expect(t(menu)).toBe("New Note");
  expect(menu).toBe("menu\u0004New Note");
  expect(englishOf(menu)).toBe("New Note");
  expect(englishOf(label)).toBe("New note");
});

test("placeholders are filled only when values are given; {{…}} and quoted braces are left alone", () => {
  expect(t("Use {{date}} for today")).toBe("Use {{date}} for today");
  expect(t("Couldn't copy {name}", { name: "a.png" })).toBe("Couldn't copy a.png");
  expect(t("{count} of {total}", { count: 3, total: 7 })).toBe("3 of 7");
  expect(interpolate("{{date}} at {time}", { date: "x", time: "9:00" })).toBe("{{date}} at 9:00");
  expect(interpolate("Type '{'{name}'}' here", { name: "x" })).toBe("Type {x} here");
  expect(interpolate("Keep {unknown} and {", { name: "x" })).toBe("Keep {unknown} and {");
  expect(interpolate("{a}}} {{b", { a: 1 })).toBe("1}} {{b");
  expect(t("Use {name}")).toBe("Use {name}");
});

test("plurals follow Intl.PluralRules and fall back to other", () => {
  expect(tn(1, "{count} note", "{count} notes")).toBe("1 note");
  expect(tn(0, "{count} note", "{count} notes")).toBe("0 notes");
  expect(tn(2, "{count} note in {folder}", "{count} notes in {folder}", { folder: "Inbox" })).toBe("2 notes in Inbox");
  install({
    language: "fr",
    translate: (key) => (key.includes("note") ? { many: "{count} notes (many)", other: "{count} n." } : undefined),
  });
  expect(tn(1, "{count} note", "{count} notes")).toBe("1 n.");
  expect(tn(1_000_000, "{count} note", "{count} notes")).toBe("1000000 notes (many)");
});

test("an installed language translates by key, context included, and English fills what it lacks", () => {
  install({
    language: "fr",
    translate: (key) => ({ "Close tab": "Fermer l’onglet", "menu\u0004New Note": "Nouvelle note" })[key],
  });
  expect(t("Close tab")).toBe("Fermer l’onglet");
  expect(tc("menu", "New Note")).toBe("Nouvelle note");
  expect(t(msgc("menu", "New Note"))).toBe("Nouvelle note");
  expect(t("Open")).toBe("Open");
  install({ language: "de", translate: () => ({ one: "eins", other: "viele" }) });
  expect(t("Anything")).toBe("viele");
  expect(tc("x", "Anything")).toBe("viele");
});

test("tx renders tags with their renderers, self-closing ones too, and refuses a mismatch", () => {
  const { container } = render(
    <p>
      {tx(
        "Press <key/> to <b>search {where}</b> first",
        { key: () => <kbd>⌘K</kbd>, b: (text) => <strong>{text}</strong> },
        { where: "notes" },
      )}
    </p>,
  );
  expect(container.innerHTML).toBe("<p>Press <kbd>⌘K</kbd> to <strong>search notes</strong> first</p>");
  expect(tx("No tags at all", {})).toBe("No tags at all");
  expect(() => tx("Read the <link>guide</link>", {})).toThrow(/renderers none/);
  expect(() => tx("Plain", { b: (text) => text })).toThrow(/tags none/);
  expect(tagsOf("<a>x</a> <br/> <b>y</b>")).toEqual(["a", "br/", "b"]);
});

test("the pseudo-locale accents and brackets text but keeps placeholders and tags", () => {
  expect(pseudoText("Open {name} <b>now</b>")).toBe("⟦Őƥéń {name} <b>ńőŵ</b>···⟧");
  expect(pseudoText("Use {{date}}")).toBe("⟦Űšé {{date}}·⟧");
  install({ language: "pseudo", locale: "en-US", translate: pseudo, mark });
  expect(t("Close tab")).toMatch(/^⟦Ćĺőšé ţàƀ·+⟧$/);
  expect(tn(2, "{count} note", "{count} notes")).toMatch(/^⟦2 ńőţéš·+⟧$/);
  expect(t("Hi {name}", { name: "Ann" })).toMatch(/^⟦Ĥí Ann·⟧$/);
  expect(mark("May")).toBe("⟦May⟧");
});
