import { describe, expect, test } from "bun:test";

import type { InlineNode, MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { parseAsciidoc, parseAsciidocInline, previewAsciidocBlocks } from "./asciidocPreview.ts";
import { filePresentation } from "./filePresentation.ts";
import { languageForPath } from "./highlight.ts";
import { knownPreview, parsePreviewOffThread } from "./markdownPreview.ts";
import { hasPreview } from "./textPreview.ts";

function flatText(nodes: InlineNode[]): string {
  return nodes.map((n) => {
    switch (n.type) {
      case "text":
      case "code":
      case "math":
        return n.value;
      case "strong":
      case "em":
      case "del":
      case "link":
      case "file":
        return flatText(n.children);
      case "image":
        return n.alt;
    }
  }).join("");
}

function paraText(block: Extract<MarkdownBlock, { type: "paragraph" }>): string {
  return block.lines.map(flatText).join("\n");
}

describe("parseAsciidoc headings & document header", () => {
  test("parses document title, header attributes, and section headings", () => {
    const doc = [
      "= My Document",
      "Jane Doe <jane@example.com>",
      "v1.2, 2026-12-16",
      ":toc: left",
      ":icons: font",
      ":ver: 0.5.17",
      "",
      "Running Ovis {ver}.",
      "",
      "== First Section",
      "=== Nested Subsection",
      "====== Deep Heading",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks[0]).toEqual({ type: "heading", level: 1, content: [{ type: "text", value: "My Document" }] });
    const paras = blocks.filter((b): b is Extract<MarkdownBlock, { type: "paragraph" }> => b.type === "paragraph");
    expect(paras.some((p) => paraText(p).includes("Running Ovis 0.5.17."))).toBe(true);
    const headings = blocks.filter((b): b is Extract<MarkdownBlock, { type: "heading" }> => b.type === "heading");
    expect(headings.map((h) => [h.level, flatText(h.content)])).toEqual([
      [1, "My Document"],
      [2, "First Section"],
      [3, "Nested Subsection"],
      [6, "Deep Heading"],
    ]);
  });

  test("ignores line comments and block comments", () => {
    const doc = [
      "// single line comment",
      "Visible paragraph.",
      "////",
      "Hidden comment block",
      "== Not a heading",
      "////",
      "After comment.",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks.every((b) => b.type === "paragraph")).toBe(true);
    expect(paraText(blocks[0] as Extract<MarkdownBlock, { type: "paragraph" }>)).toBe("Visible paragraph.");
    expect(paraText(blocks[1] as Extract<MarkdownBlock, { type: "paragraph" }>)).toBe("After comment.");
  });
});

describe("parseAsciidocInline", () => {
  test("parses bold, italic, mono, unconstrained, strikethrough, and math", () => {
    const nodes = parseAsciidocInline("Hello *bold* and _italic_ and `code` and **un**constrained and [.line-through]#old# and latexmath:[E=mc^2]");
    expect(nodes.some((n) => n.type === "strong" && flatText(n.children) === "bold")).toBe(true);
    expect(nodes.some((n) => n.type === "em" && flatText(n.children) === "italic")).toBe(true);
    expect(nodes.some((n) => n.type === "code" && n.value === "code")).toBe(true);
    expect(nodes.some((n) => n.type === "strong" && flatText(n.children) === "un")).toBe(true);
    expect(nodes.some((n) => n.type === "del" && flatText(n.children) === "old")).toBe(true);
    expect(nodes.some((n) => n.type === "math" && n.value === "E=mc^2")).toBe(true);
  });

  test("parses URLs, link macros, xref, inline images, and passthrough monospace", () => {
    const nodes = parseAsciidocInline("See https://example.com[Example], https://bare.example/path, link:docs/guide.adoc[Guide], xref:other.adoc#sec[Other], <<intro,Intro>>, image:icon.png[Icon], +*literal*+");
    expect(nodes.some((n) => n.type === "link" && n.href === "https://example.com" && flatText(n.children) === "Example")).toBe(true);
    expect(nodes.some((n) => n.type === "link" && n.href === "https://bare.example/path")).toBe(true);
    expect(nodes.some((n) => n.type === "file" && n.path === "docs/guide.adoc" && flatText(n.children) === "Guide")).toBe(true);
    expect(nodes.some((n) => n.type === "file" && n.path === "other.adoc" && flatText(n.children) === "Other")).toBe(true);
    expect(nodes.some((n) => n.type === "image" && n.src === "icon.png" && n.alt === "Icon")).toBe(true);
    expect(nodes.some((n) => n.type === "code" && n.value === "*literal*")).toBe(true);
  });

  test("does not break snake_case identifiers into italic", () => {
    const nodes = parseAsciidocInline("Check foo_bar_baz and a_b.");
    expect(nodes.some((n) => n.type === "em")).toBe(false);
    expect(flatText(nodes)).toBe("Check foo_bar_baz and a_b.");
  });

  test("rejects unsafe javascript: URLs", () => {
    const nodes = parseAsciidocInline("Bad link:javascript:alert(1)[click] here");
    expect(nodes.some((n) => n.type === "link")).toBe(false);
  });
});

describe("parseAsciidoc blocks", () => {
  test("parses source code blocks, mermaid blocks, and literal blocks", () => {
    const doc = [
      "[source,bash]",
      "----",
      "echo 'hello'",
      "----",
      "",
      "[mermaid]",
      "----",
      "graph TD;",
      "  A-->B;",
      "----",
      "",
      "....",
      "verbatim text",
      "....",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks).toEqual([
      { type: "code", language: "bash", value: "echo 'hello'" },
      { type: "code", language: "mermaid", value: "graph TD;\n  A-->B;" },
      { type: "code", language: "", value: "verbatim text" },
    ]);
  });

  test("parses single-line and block admonitions", () => {
    const doc = [
      "NOTE: Simple note with *bold*.",
      "",
      "[WARNING]",
      "====",
      "Dangerous operation.",
      "",
      "Second line.",
      "====",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks[0]?.type).toBe("blockquote");
    expect(blocks[1]?.type).toBe("blockquote");
    const first = blocks[0] as Extract<MarkdownBlock, { type: "blockquote" }>;
    const second = blocks[1] as Extract<MarkdownBlock, { type: "blockquote" }>;
    expect(paraText(first.blocks[0] as Extract<MarkdownBlock, { type: "paragraph" }>)).toContain("NOTE");
    expect(paraText(second.blocks[0] as Extract<MarkdownBlock, { type: "paragraph" }>)).toContain("WARNING");
    expect(second.blocks.length).toBeGreaterThanOrEqual(2);
  });

  test("parses block quotes with attribution, thematic breaks, block images, and includes", () => {
    const doc = [
      "[quote, Edsger Dijkstra, EWD]",
      "____",
      "Simplicity is prerequisite for reliability.",
      "____",
      "",
      "'''",
      "",
      "image::images/arch.png[Architecture,640]",
      "",
      "include::chapters/intro.adoc[]",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks[0]?.type).toBe("blockquote");
    expect(blocks[1]).toEqual({ type: "hr" });
    expect(blocks[2]?.type).toBe("paragraph");
    const imgLine = (blocks[2] as Extract<MarkdownBlock, { type: "paragraph" }>).lines[0]!;
    expect(imgLine[0]?.type).toBe("image");
    if (imgLine[0]?.type === "image") {
      expect(imgLine[0].src).toBe("images/arch.png");
      expect(imgLine[0].alt).toBe("Architecture");
      expect(imgLine[0].width).toBe(640);
    }
    expect(blocks[3]?.type).toBe("paragraph");
    const incLine = (blocks[3] as Extract<MarkdownBlock, { type: "paragraph" }>).lines[0]!;
    expect(incLine.some((n) => n.type === "file" && n.path === "chapters/intro.adoc")).toBe(true);
  });

  test("parses tables with header and multi-line cells", () => {
    const doc = [
      '[cols="1,2", options="header"]',
      "|===",
      "| Name | Description",
      "",
      "| alpha",
      "| First *item*",
      "",
      "| beta",
      "| Second `item`",
      "|===",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks).toHaveLength(1);
    const tbl = blocks[0] as Extract<MarkdownBlock, { type: "table" }>;
    expect(tbl.type).toBe("table");
    expect(tbl.header.map(flatText)).toEqual(["Name", "Description"]);
    expect(tbl.rows.map((r) => r.map(flatText))).toEqual([
      ["alpha", "First item"],
      ["beta", "Second item"],
    ]);
  });

  test("parses nested lists, checklists, ordered lists, and description lists", () => {
    const doc = [
      "* [x] Done task",
      "* [ ] Open task",
      "** Nested bullet",
      "",
      ". Step one",
      ".. Substep",
      ". Step two",
      "",
      "CPU:: Central Processing Unit",
      "RAM:: Random Access Memory",
    ].join("\n");

    const blocks = parseAsciidoc(doc);
    expect(blocks[0]?.type).toBe("list");
    const ul = blocks[0] as Extract<MarkdownBlock, { type: "list" }>;
    expect(ul.ordered).toBe(false);
    expect(ul.items[0]?.checked).toBe(true);
    expect(ul.items[1]?.checked).toBe(false);
    expect(ul.items[1]?.blocks?.some((b) => b.type === "list")).toBe(true);

    expect(blocks[1]?.type).toBe("list");
    const ol = blocks[1] as Extract<MarkdownBlock, { type: "list" }>;
    expect(ol.ordered).toBe(true);
    expect(ol.items).toHaveLength(2);
    expect(ol.items[0]?.blocks?.some((b) => b.type === "list" && b.ordered)).toBe(true);

    expect(blocks[2]?.type).toBe("list");
  });

  test("returns null when preview exceeds element limit", () => {
    const hugeList = Array.from({ length: 35_000 }, (_, i) => `* item ${i}`).join("\n");
    expect(previewAsciidocBlocks(hugeList)).toBeNull();
  });

  test("handles adversarial unclosed delimiters quickly without quadratic blowup", () => {
    const cases = [
      "*".repeat(20_000),
      "_".repeat(20_000),
      "`".repeat(20_000),
      "[".repeat(20_000),
      "https://example.com[".repeat(2_000),
      "====\n".repeat(1_000),
    ];
    for (const input of cases) {
      const t0 = performance.now();
      parseAsciidoc(input);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});

describe("AsciiDoc viewer integration", () => {
  test("recognizes .adoc and .asciidoc for language, preview, and panel presentation", () => {
    expect(languageForPath("/docs/README.adoc")).toBe("asciidoc");
    expect(languageForPath("/docs/GUIDE.ASCIIDOC")).toBe("asciidoc");
    expect(hasPreview("asciidoc")).toBe(true);
    expect(filePresentation("/docs/README.adoc")).toBe("panel");
    expect(filePresentation("/docs/GUIDE.asciidoc")).toBe("panel");
  });

  test("parses AsciiDoc in the off-thread worker and caches by format", async () => {
    const sample = "= Worker Doc\n\n== Section\n\n* item 1\n* item 2\n";
    const blocks = await parsePreviewOffThread(sample, "asciidoc").promise;
    expect(blocks).not.toBeNull();
    expect(blocks![0]).toEqual({ type: "heading", level: 1, content: [{ type: "text", value: "Worker Doc" }] });
    expect(knownPreview(sample, "asciidoc")).toEqual(blocks);
    expect(knownPreview(sample, "markdown")).toBeUndefined();
  });
});

describe("CodeRabbit edge-case regressions", () => {
  test("resolves relative image targets against :imagesdir: but leaves absolute/URL targets intact", () => {
    const doc = [
      ":imagesdir: assets/",
      "",
      "Inline image:icon.png[Icon] and https image:https://example.com/a.png[Remote].",
      "",
      "image::diagram.png[Diagram,320]",
      "",
      "image::/abs/pic.png[Abs]",
    ].join("\n");
    const blocks = parseAsciidoc(doc);
    const p0 = blocks[0] as Extract<MarkdownBlock, { type: "paragraph" }>;
    const inlineImgs = p0.lines[0]!.filter((n): n is Extract<InlineNode, { type: "image" }> => n.type === "image");
    expect(inlineImgs.map((img) => img.src)).toEqual(["assets/icon.png", "https://example.com/a.png"]);
    const p1 = blocks[1] as Extract<MarkdownBlock, { type: "paragraph" }>;
    expect((p1.lines[0]![0] as Extract<InlineNode, { type: "image" }>).src).toBe("assets/diagram.png");
    const p2 = blocks[2] as Extract<MarkdownBlock, { type: "paragraph" }>;
    expect((p2.lines[0]![0] as Extract<InlineNode, { type: "image" }>).src).toBe("/abs/pic.png");
  });

  test("renders a bare URL as a single flat link and forbids nested links in explicit labels", () => {
    const bare = parseAsciidocInline("Visit https://example.com/docs today.");
    const bareLink = bare.find((n): n is Extract<InlineNode, { type: "link" }> => n.type === "link");
    expect(bareLink).toEqual({
      type: "link",
      href: "https://example.com/docs",
      children: [{ type: "text", value: "https://example.com/docs" }],
    });

    const explicit = parseAsciidocInline("https://example.com[*Bold* https://nested.example]");
    const expLink = explicit[0] as Extract<InlineNode, { type: "link" }>;
    expect(expLink.type).toBe("link");
    expect(expLink.children.some((c) => c.type === "strong")).toBe(true);
    expect(expLink.children.some((c) => c.type === "link")).toBe(false);
  });

  test("keeps wrapped continuation text in the last cell of a full table row", () => {
    const doc = [
      "[cols=\"1,2\"]",
      "|===",
      "| Name | First part",
      "second part",
      "| Next | Value",
      "|===",
    ].join("\n");
    const tbl = parseAsciidoc(doc)[0] as Extract<MarkdownBlock, { type: "table" }>;
    expect(tbl.header).toEqual([]);
    expect(tbl.rows.map((r) => r.map(flatText))).toEqual([
      ["Name", "First part second part"],
      ["Next", "Value"],
    ]);
  });

  test("keeps headerless tables in tbody with empty header, and preserves trailing empty cells", () => {
    const doc = [
      "|===",
      "| Alice |",
      "| Bob | Ready",
      "|===",
    ].join("\n");
    const tbl = parseAsciidoc(doc)[0] as Extract<MarkdownBlock, { type: "table" }>;
    expect(tbl.header).toEqual([]);
    expect(tbl.rows.map((r) => r.map(flatText))).toEqual([
      ["Alice", ""],
      ["Bob", "Ready"],
    ]);
  });

  test("preserves explicit starting number for numbered lists and [start=N] dot lists", () => {
    const doc = [
      "4. Step four",
      "5. Step five",
      "",
      "[start=7]",
      ". Seventh",
      ". Eighth",
      "",
      "Next list:",
      "",
      ". Default first",
      ". Default second",
    ].join("\n");
    const blocks = parseAsciidoc(doc);
    const l1 = blocks[0] as Extract<MarkdownBlock, { type: "list" }>;
    const l2 = blocks[1] as Extract<MarkdownBlock, { type: "list" }>;
    const l3 = blocks[3] as Extract<MarkdownBlock, { type: "list" }>;
    expect(l1.start).toBe(4);
    expect(l2.start).toBe(7);
    expect(l3.start).toBeUndefined();
  });
});
