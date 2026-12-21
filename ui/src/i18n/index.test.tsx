// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { englishOf, install, interpolate, msg, msgc, t, tagsOf, tc, tn, tnc, tx, type MessageKey } from "./index";
import { mark, pseudoText, translate as pseudo } from "./pseudo";

afterEach(() => install({ language: "en" }));

/** Text these tests make up: keys.ts holds only what the app's own calls write, so it is cast. */
const made = (text: string) => text as never;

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
  expect(t(made("Use {{date}} for today"))).toBe(made("Use {{date}} for today"));
  expect(t(made("Couldn't copy {name}"), { name: "a.png" })).toBe("Couldn't copy a.png");
  expect(t(made("{count} of {total}"), { count: 3, total: 7 })).toBe("3 of 7");
  expect(interpolate("{{date}} at {time}", { date: "x", time: "9:00" })).toBe("{{date}} at 9:00");
  expect(interpolate("Type '{'{name}'}' here", { name: "x" })).toBe("Type {x} here");
  expect(interpolate("Keep {unknown} and {", { name: "x" })).toBe("Keep {unknown} and {");
  expect(interpolate("{a}}} {{b", { a: 1 })).toBe("1}} {{b");
  expect(t(made("Use {name}"))).toBe(made("Use {name}"));
});

test("plurals follow Intl.PluralRules and fall back to other", () => {
  expect(tn(1, "{count} note", "{count} notes")).toBe("1 note");
  expect(tn(0, "{count} note", "{count} notes")).toBe("0 notes");
  expect(tn(2, "{count} note in {folder}", made("{count} notes in {folder}"), { folder: "Inbox" })).toBe(
    "2 notes in Inbox",
  );
  install({
    language: "fr",
    translate: (key) => (key.includes("note") ? { many: "{count} notes (many)", other: "{count} n." } : undefined),
  });
  expect(tn(1, "{count} note", "{count} notes")).toBe("1 n.");
  expect(tn(1_000_000, "{count} note", "{count} notes")).toBe("1000000 notes (many)");
});

test("a plural in context is keyed by its context, so it is translated apart from the same English", () => {
  const replace = "count in a replace message";
  expect(tnc(replace, 1, "{count} note", "{count} notes")).toBe("1 note");
  expect(tnc(replace, 3, "{count} note", "{count} notes", { count: "3,000" })).toBe("3,000 notes");
  const keys: string[] = [];
  install({
    language: "fr",
    translate: (key) => {
      keys.push(key);
      return key.startsWith(`${replace}\u0004`)
        ? { one: "{count} note (remplacement)", other: "{count} notes (r.)" }
        : undefined;
    },
  });
  expect(tnc(replace, 1, "{count} note", "{count} notes")).toBe("1 note (remplacement)");
  expect(tnc(replace, 2, "{count} note", "{count} notes")).toBe("2 notes (r.)");
  expect(tn(2, "{count} note", "{count} notes")).toBe("2 notes");
  expect(keys).toEqual([
    `${replace}\u0004{count} note\u0005{count} notes`,
    `${replace}\u0004{count} note\u0005{count} notes`,
    "{count} note\u0005{count} notes",
  ]);
  install({ language: "pseudo", locale: "en-US", translate: pseudo, mark });
  expect(tnc(replace, 2, "{count} note", "{count} notes")).toMatch(/^⟦2 ńőţéš·+⟧$/);
  // @ts-expect-error: this plural is not extracted in that context, so no catalogue could translate it.
  expect(tnc("menu", 2, "{count} note", "{count} notes")).toMatch(/^⟦2 ńőţéš·+⟧$/);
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
  expect(t(made("Anything"))).toBe("viele");
  expect(tc("x", made("Anything"))).toBe("viele");
});

test("tx renders tags with their renderers, self-closing ones too, and refuses a mismatch", () => {
  const { container } = render(
    <p>
      {tx(
        made("Press <key/> to <b>search {where}</b> first"),
        { key: () => <kbd>⌘K</kbd>, b: (text) => <strong>{text}</strong> },
        { where: "notes" },
      )}
    </p>,
  );
  expect(container.innerHTML).toBe("<p>Press <kbd>⌘K</kbd> to <strong>search notes</strong> first</p>");
  expect(tx(made("No tags at all"), {})).toBe(made("No tags at all"));
  expect(() => tx(made("Read the <link>guide</link>"), {})).toThrow(/renderers none/);
  expect(() => tx(made("Plain"), { b: (text) => text })).toThrow(/tags none/);
  expect(tagsOf("<a>x</a> <br/> <b>y</b>")).toEqual(["a", "br/", "b"]);
});

test("the pseudo-locale accents and brackets text but keeps placeholders and tags", () => {
  expect(pseudoText("Open {name} <b>now</b>")).toBe("⟦Őƥéń {name} <b>ńőŵ</b>···⟧");
  expect(pseudoText("Use {{date}}")).toBe("⟦Űšé {{date}}·⟧");
  install({ language: "pseudo", locale: "en-US", translate: pseudo, mark });
  expect(t("Close tab")).toMatch(/^⟦Ćĺőšé ţàƀ·+⟧$/);
  expect(tn(2, "{count} note", "{count} notes")).toMatch(/^⟦2 ńőţéš·+⟧$/);
  expect(t(made("Hi {name}"), { name: "Ann" })).toMatch(/^⟦Ĥí Ann·⟧$/);
  expect(mark("May")).toBe("⟦May⟧");
});

test("a value is never markup: tags come from the template, then values fill text and tag bodies", () => {
  const strong = { strong: (text: string) => <strong>{text}</strong> };
  for (const title of ["a<b", "<b>x</b>", "<key/>", "Inbox <-> Board"]) {
    const { container } = render(<p>{tx(made("Editing <strong>{title}</strong> now"), strong, { title })}</p>);
    expect(container.querySelector("strong")?.textContent).toBe(title);
    expect(container.textContent).toBe(`Editing ${title} now`);
    cleanup();
  }
  // A value that holds braces is written as it is: its braces are never placeholders or quotes.
  for (const title of ["{title}", "{where}", "a}b{c", "{{x}}", "'{'", "{"]) {
    const { container } = render(
      <p>{tx(made("Editing <strong>{title}</strong> in {where}"), strong, { title, where: "{title}" })}</p>,
    );
    expect(container.querySelector("strong")?.textContent).toBe(title);
    expect(container.textContent).toBe(`Editing ${title} in {title}`);
    cleanup();
  }
  // A value that looks like a tag gets no renderer, even one the call has.
  const { container } = render(
    <p>{tx(made("Open <key/> {name}"), { key: () => <kbd>K</kbd> }, { name: "<key/>" })}</p>,
  );
  expect(container.innerHTML).toBe("<p>Open <kbd>K</kbd> &lt;key/&gt;</p>");
});

test("text the extractor did not collect is a type error, even held in a constant", () => {
  const label = "Not a key anywhere in the app";
  // @ts-expect-error: "Not a key anywhere in the app" is not in keys.ts, so no catalogue could translate it.
  expect(t(label)).toBe(label);
  // @ts-expect-error: a plain string can't be extracted.
  expect(t(String(label))).toBe(label);
  // @ts-expect-error: the same for tc, keyed with its context.
  expect(tc("menu", label)).toBe(label);
  // @ts-expect-error: and for msg.
  expect(t(msg(label))).toBe(label);
  // A key that keys.ts holds passes, in a constant too.
  const close = "Close tab";
  expect(t(close)).toBe("Close tab");
});

test("an empty translation falls back to English", () => {
  install({ language: "fr", translate: () => "" });
  expect(t("Close tab")).toBe("Close tab");
  install({ language: "fr", translate: () => ({ one: "", other: "" }) });
  expect(tn(2, "{count} note", made("{count} notes"))).toBe("2 notes");
  install({ language: "fr", translate: () => ({ one: "", other: "{count} n." }) });
  expect(tn(1, "{count} note", made("{count} notes"))).toBe("1 n.");
});

test("English text keeps English plural rules in another language", () => {
  install({ language: "fr", translate: () => undefined });
  // French counts 0 as singular; the English fallback must still say "0 notes".
  expect(tn(0, "{count} note", made("{count} notes"))).toBe("0 notes");
  install({ language: "fr", translate: () => ({ one: "{count} note (fr)", other: "{count} notes (fr)" }) });
  expect(tn(0, "{count} note", made("{count} notes"))).toBe("0 note (fr)");
});

test("a missing value is written as before and warned about in development", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(t(made("Hi {name}"), { name: undefined })).toBe("Hi undefined");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("{name} is undefined"));
  warn.mockRestore();
});
