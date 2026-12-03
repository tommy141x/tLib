import { afterEach, describe, expect, it } from "bun:test";
import { render } from "@solidjs/web";
import { ANCHORS } from "../src/menu/protocol";
import { FormattedText } from "../src/menu/text";

// Moved from tMenu (2026-12-03): these assert tLib's own menu stylesheet, so they
// live with it. jsdom/happy-dom resolve neither custom properties nor media queries,
// so the geometry is asserted against the stylesheet text itself.
const read = async (file: string) =>
  (await Bun.file(new URL(file, import.meta.url)).text()).replaceAll("\r\n", "\n");
const scopedStyles = await read("../src/menu/menu.css");
const scopedTokens = await read("../src/menu/tokens.css");
// Drop the scope prefix so every selector below reads as it does in the sheet's
// own rules.
const styles = scopedStyles
  .replaceAll(":where(.tlib-menu) ", "")
  .replaceAll(".tlib-menu {", ":root {");
const tokens = scopedTokens.replaceAll(".tlib-menu {", ":root {");

it("isolates element styles and tokens from other tLib surfaces", () => {
  expect(scopedStyles).not.toMatch(/^(?:\*|html|body|button|input|h1|kbd)\s*\{/m);
  expect(scopedStyles).toContain(":where(.tlib-menu) button");
  expect(scopedStyles).not.toContain(":root");
  // The first rule, after the file's header comment, is the scoped token block.
  expect(scopedTokens.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, "")).toStartWith(".tlib-menu {");
});

// Declarations of one rule, comments and layout stripped, in source order.
function declarations(source: string, selector: string): string[] {
  // Leading newline so the first rule in a file is findable and so ".row-label"
  // cannot match inside ".menu-row.is-disabled .row-label".
  const sheet = `\n${source}`;
  const start = sheet.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`No rule for ${selector}`);
  const open = sheet.indexOf("{", start);
  const body = sheet.slice(open + 1, sheet.indexOf("}", open));
  return body
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(";")
    .map((part) => part.trim().replace(/\s+/g, " "))
    .filter(Boolean);
}
const names = (list: string[]) =>
  list.map((declaration) => declaration.slice(0, declaration.indexOf(":")));

describe("default geometry", () => {
  it("is fixed pixels with no tall-viewport step", () => {
    // tokens.css: the default skin is chrome beside the game, not a scaleform, so it
    // no longer steps up at 1200px/1800px tall. Ordered, so a step inserted between
    // two others is a failure and not an addition.
    expect([...styles.matchAll(/@media \(([^)]+)\)/g)].map((match) => match[1])).toEqual([
      "max-height: 800px",
      "max-height: 650px",
      "max-width: 600px",
      "prefers-reduced-motion: reduce",
    ]);
    const geometry = [
      "--menu-width",
      "--row-height",
      "--heading-height",
      "--brand-height",
      "--brand-font",
      "--brand-title-font",
      "--heading-font",
      "--row-font",
    ];
    const root = declarations(tokens, ":root");
    const tokenNames = names(root);
    const first = tokenNames.indexOf("--menu-width");
    expect(tokenNames.slice(first, first + geometry.length + 2)).toEqual([
      ...geometry,
      "--safe-top",
      "--safe-left",
    ]);
    expect(root.filter((declaration) => geometry.includes(names([declaration])[0] ?? ""))).toEqual([
      "--menu-width: 360px",
      "--row-height: 34px",
      "--heading-height: 38px",
      "--brand-height: 46px",
      "--brand-font: 16px",
      "--brand-title-font: 16px",
      "--heading-font: 15px",
      "--row-font: 14px",
    ]);
    // And the panel gives way to the viewport before it overflows it.
    expect(declarations(styles, ".menu-panel")).toContain(
      "width: min(var(--menu-width), calc(100vw - 2 * var(--safe-left)))"
    );
  });

  it("reads every sized text from a token rather than a literal", () => {
    for (const [selector, declaration] of [
      [".brand-word", "font-size: var(--brand-font)"],
      [".brand-word.source-title", "font-size: var(--brand-title-font)"],
      [".row-main", "font-size: var(--row-font)"],
    ] as const)
      expect(declarations(styles, selector)).toContain(declaration);
  });
});

describe("panel anchors", () => {
  it("declares all nine, in reading order, each off the safe insets and nothing else", () => {
    // Ordered and exclusive: an anchor the validator accepts but the stylesheet
    // does not place leaves the panel wherever the previous one left it, and an
    // extra .align-* rule here is a class nothing can ever produce.
    const rules = [...styles.matchAll(/\n\.menu-panel\.align-([a-z-]+) \{/g)].map(
      (match) => match[1]
    );
    expect(rules).toEqual(ANCHORS as unknown as string[]);
    // Every rule writes all four insets, so none of them inherits a stale edge
    // from .menu-panel's own top/left when the player moves the panel.
    for (const anchor of rules) {
      expect(names(declarations(styles, `.menu-panel.align-${anchor}`)).slice(0, 4)).toEqual([
        "top",
        "left",
        "right",
        "bottom",
      ]);
    }
    expect(declarations(styles, ".menu-panel.align-top-left")).toEqual([
      "top: var(--safe-top)",
      "left: var(--safe-left)",
      "right: auto",
      "bottom: auto",
    ]);
    expect(declarations(styles, ".menu-panel.align-middle-center")).toEqual([
      "top: 50%",
      "left: 50%",
      "right: auto",
      "bottom: auto",
      "translate: -50% -50%",
    ]);
    expect(declarations(styles, ".menu-panel.align-bottom-right")).toEqual([
      "top: auto",
      "left: auto",
      "right: var(--safe-left)",
      "bottom: var(--safe-top)",
    ]);
    // Centring is on `translate`, never `transform`: .menu-panel's entry keyframes
    // own transform, and a centring transform would become their implicit
    // to-keyframe and animate the panel in from its uncentred position.
    expect([...styles.matchAll(/\n\.menu-panel\.align-[a-z-]+ \{[^}]*transform:/g)]).toHaveLength(
      0
    );
    // The three columns centre horizontally, the three middles vertically, and the
    // centre of the screen does both.
    expect([...styles.matchAll(/translate: /g)]).toHaveLength(5);
    expect([...styles.matchAll(/translate: -50% 0/g)]).toHaveLength(2);
    expect([...styles.matchAll(/translate: 0 -50%/g)]).toHaveLength(2);
    expect([...styles.matchAll(/translate: -50% -50%/g)]).toHaveLength(1);
  });

  it("keeps every anchor inside the safe insets", async () => {
    // Never wider than the viewport less both insets, never taller, so a centred
    // anchor can only clip if the panel outgrows the viewport, which these forbid.
    expect(declarations(styles, ".menu-panel")).toContain(
      "width: min(var(--menu-width), calc(100vw - 2 * var(--safe-left)))"
    );
    expect(declarations(styles, ".menu-panel")).toContain(
      "max-height: calc(100vh - 2 * var(--safe-top))"
    );
    // The shared host, not the scoped menu, owns viewport overflow.
    const hostStyles = await read("../src/global.css");
    const viewport = hostStyles.match(/html,\s*body\s*\{([^}]+)\}/)?.[1];
    expect(viewport).toBeDefined();
    expect(
      viewport
        ?.split(";")
        .map((value) => value.trim())
        .filter(Boolean)
    ).toEqual([
      "margin: 0",
      "padding: 0",
      "width: 100%",
      "height: 100%",
      "overflow: hidden",
      "background: transparent",
    ]);
  });

  it("hides by paint alone, so nothing about the panel is torn down", () => {
    expect(declarations(styles, ".menu-panel.is-hidden")).toEqual([
      "visibility: hidden",
      "pointer-events: none",
    ]);
    expect([...styles.matchAll(/\.menu-panel\.is-hidden/g)]).toHaveLength(1);
  });
});

describe("brand header", () => {
  it("leaves the stock header untouched and gates every branded rule behind a class", () => {
    // The stock header is a chrome band; the gradient exists only behind
    // .has-accent, so with no branding pushed, or a value the validator rejected,
    // nothing below can match.
    expect(declarations(styles, ".menu-brand")).toEqual([
      "position: relative",
      "overflow: hidden",
      "height: var(--brand-height)",
      "display: flex",
      "align-items: center",
      "gap: 8px",
      "padding: 0 12px",
      "background: var(--menu-chrome)",
      "border-bottom: 1px solid var(--border)",
      "color: var(--brand-ink, inherit)",
    ]);
    expect(declarations(styles, ".menu-panel.has-accent .menu-brand")).toEqual([
      "background: linear-gradient(110deg, var(--brand-from), var(--brand-to))",
    ]);
    // Absolutely positioned and sized to the header, so it can never change the
    // header's height.
    expect(declarations(styles, ".brand-banner")).toEqual([
      "position: absolute",
      "inset: 0",
      "width: 100%",
      "height: 100%",
      "object-fit: cover",
    ]);
    expect(declarations(styles, ".brand-word")).toEqual([
      "position: relative",
      "min-width: 0",
      "overflow: hidden",
      "text-overflow: ellipsis",
      "white-space: nowrap",
      "font-size: var(--brand-font)",
      "font-weight: 600",
    ]);
    // No branding token leaks into the token block, where it would apply with
    // nothing pushed.
    expect([...tokens.matchAll(/--brand-(from|to|ink)/g)]).toHaveLength(0);
  });
});

describe("row geometry", () => {
  it("bounds every element that competes with the row label for width", () => {
    // A long right label once crushed the label itself, the only flex item with
    // min-width: 0, to 0px.
    expect(declarations(styles, ".row-right-label")).toEqual([
      "margin-left: auto",
      "min-width: 0",
      "max-width: 50%",
      "overflow: hidden",
      "text-overflow: ellipsis",
      "white-space: nowrap",
      "font-size: 13px",
    ]);
    expect(declarations(styles, ".row-choice")).toEqual([
      "display: flex",
      "align-items: stretch",
      "max-width: 45%",
      "padding-right: 4px",
    ]);
    // The source title clears the close button; the clipping comes from .brand-word.
    expect(declarations(styles, ".brand-word.source-title")).toEqual([
      "max-width: calc(100% - 76px)",
      "font-size: var(--brand-title-font)",
    ]);
    // A group heading is a row and gets one clipped line, not a taller row.
    expect(declarations(styles, ".row-status")).toEqual([
      "width: 100%",
      "display: flex",
      "align-items: center",
      "justify-content: center",
      "padding: 0 10px",
      "overflow: hidden",
      "white-space: nowrap",
    ]);
    // The label stays the item that yields, which is only safe because the ones
    // above cannot take everything.
    expect(declarations(styles, ".row-label")).toEqual(["flex: 1", "min-width: 0"]);
    expect(declarations(styles, ".row-slider")).toEqual([
      "width: 45%",
      "display: flex",
      "align-items: center",
      "gap: 8px",
      "padding: 0 10px 0 4px",
    ]);
  });

  it("asks for pre-line only where a line break may change the height", () => {
    for (const selector of [".description-panel p", ".confirmation p"]) {
      expect(declarations(styles, selector)).toContain("white-space: pre-line");
    }
    // Nothing inside a fixed-height row does. An inline style would beat all of
    // these rules, so FormattedText, which paints row labels as well as
    // descriptions, must not set white-space at all.
    expect([...styles.matchAll(/white-space: pre-line/g)]).toHaveLength(2);
  });
});

describe("formatted spans", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    dispose?.();
    dispose = undefined;
  });

  it("carries colour inline and layout nowhere", () => {
    const host = document.createElement("div");
    document.body.append(host);
    dispose = render(() => <FormattedText text="~y~Roll~s~ Front~n~Second line" />, host);
    const spans = [...host.querySelectorAll<HTMLElement>("span")];
    expect(spans.map((span) => span.textContent)).toEqual(["Roll", " Front", "\n", "Second line"]);
    // happy-dom keeps the hex the component wrote where jsdom serialised rgb(), so the
    // colour is compared as a value, not as a spelling.
    const yellow = /^(?:#f0c850|rgb\(240, 200, 80\))$/i;
    expect(spans[0]?.style.color).toMatch(yellow);
    expect(spans.slice(1).map((span) => span.style.color)).toEqual(["", "", ""]);
    expect(spans.map((span) => span.style.whiteSpace)).toEqual(["", "", "", ""]);
    // Colour is the only inline declaration anywhere.
    expect(spans[0]?.getAttribute("style")?.replace(/;\s*$/, "")).toMatch(
      /^color: (?:#f0c850|rgb\(240, 200, 80\))$/i
    );
    expect(spans.slice(1).map((span) => span.getAttribute("style"))).toEqual([null, null, null]);
    host.remove();
  });
});
