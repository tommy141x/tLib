import { describe, expect, it } from "bun:test";
import { en } from "../src/menu/locales/en";
import { fr } from "../src/menu/locales/fr";

// The menu's own chrome strings. Resource catalogs (tMenu's) are checked in their
// own repos; these were asserted there too until 2026-12-03, merged with tMenu's
// content, so every chrome string added here broke tMenu's counts.
describe("menu chrome dictionaries", () => {
  const french = fr as Record<string, string | undefined>;
  const slots = (text: string) =>
    (text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).map((slot) => slot.replace(/\s+/g, "")).sort();
  const tokens = (text: string) =>
    (text.match(/~[^~\r\n]+~/g) ?? []).map((token) => token.toLowerCase());

  it("ships an identity English inventory that French covers exactly", () => {
    const keys = Object.keys(en);
    // Exact, not a lower bound: a string that quietly appears here is one nobody
    // translated on purpose.
    expect(keys).toHaveLength(59);
    expect(keys.filter((key) => (en as Record<string, string>)[key] !== key)).toEqual([]);
    expect(Object.keys(fr).filter((key) => !(key in en))).toEqual([]);
    expect(keys.filter((key) => french[key] === undefined)).toEqual([]);
  });

  it("keeps every {{ placeholder }} the source declares", () => {
    const templated = Object.keys(en).filter((key) => slots(key).length);
    expect(templated).toEqual([
      "Option {{ index }} of {{ total }}",
      "Showing {{ from }}–{{ to }} of {{ total }}",
      "{{ label }}, on",
      "{{ label }}, off",
      "Previous {{ label }}",
      "Next {{ label }}",
      "Color {{ index }} of {{ total }}",
      "About {{ resource }} itself — reaches TIMMYG Studios, not your server's staff.",
    ]);
    for (const key of templated) expect(slots(french[key] ?? "")).toEqual(slots(key));
  });

  it("reproduces the ~colour~ markup of every entry that carries any", () => {
    // i18n.ts falls back to the English source on a markup mismatch, so a sloppy
    // translation would lose itself silently.
    const marked = Object.keys(fr).filter((key) => tokens(key).length);
    expect(
      marked.filter((key) => tokens(french[key] ?? "").join(" ") !== tokens(key).join(" "))
    ).toEqual([]);
  });
});
