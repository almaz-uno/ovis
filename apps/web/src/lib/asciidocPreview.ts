import type { InlineNode, ListBlock, ListItem, MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { LIST_NUMBER_LIMIT, trimUrl } from "../../../../packages/protocol/markdown.ts";
import { markdownFileNode, safeMarkdownHref } from "../../../../packages/protocol/markdownLinks.ts";
import { PREVIEW_ELEMENT_LIMIT, previewElements } from "./textPreview.ts";

const BUILTIN_ATTRS: Record<string, string> = {
  sp: " ",
  nbsp: "\u00a0",
  zwsp: "\u200b",
  wj: "\u2060",
  apos: "'",
  quot: "\"",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  deg: "\u00b0",
  plus: "+",
  brvbar: "\u00a6",
  vbar: "|",
  amp: "&",
  lt: "<",
  gt: ">",
  startsb: "[",
  endsb: "]",
  caret: "^",
  asterisk: "*",
  tilde: "~",
  backslash: "\\",
  backtick: "`",
  two_colons: "::",
  two_semicolons: ";;",
  cpp: "C++",
  mdash: "\u2014",
  ndash: "\u2013",
  empty: "",
};

const ADMONITIONS: Record<string, string> = {
  NOTE: "NOTE",
  TIP: "TIP",
  IMPORTANT: "IMPORTANT",
  WARNING: "WARNING",
  CAUTION: "CAUTION",
};

interface PendingMeta {
  title: string | null;
  attrsRaw: string | null;
  style: string | null;
  lang: string | null;
  cols: number | null;
  hasHeaderOption: boolean;
  noHeaderOption: boolean;
  quoteAuthor: string | null;
  quoteSource: string | null;
  start: number | null;
}

const EMPTY_META = (): PendingMeta => ({
  title: null,
  attrsRaw: null,
  style: null,
  lang: null,
  cols: null,
  hasHeaderOption: false,
  noHeaderOption: false,
  quoteAuthor: null,
  quoteSource: null,
  start: null,
});

function hasMeta(meta: PendingMeta): boolean {
  return meta.title !== null || meta.attrsRaw !== null || meta.style !== null;
}

function expandAttrs(text: string, attrs: Map<string, string>): string {
  if (!text.includes("{")) return text;
  return text.replace(/\\?\{([A-Za-z0-9_][A-Za-z0-9_-]*)\}/g, (full, name: string) => {
    if (full.startsWith("\\")) return full.slice(1);
    const custom = attrs.get(name);
    if (custom !== undefined) return custom;
    const builtin = BUILTIN_ATTRS[name];
    return builtin !== undefined ? builtin : full;
  });
}

function parseColsCount(spec: string): number | null {
  const s = spec.trim().replace(/^["']|["']$/g, "");
  if (!s) return null;
  const mult = /^(\d+)\s*\*/.exec(s);
  if (mult !== null && !s.includes(",")) {
    const n = Number(mult[1]);
    return Number.isFinite(n) && n > 0 && n <= 32 ? n : null;
  }
  let count = 0;
  for (const part of s.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s*\*/.exec(trimmed);
    count += m ? Number(m[1]) : 1;
  }
  return count > 0 && count <= 32 ? count : null;
}

function splitAttrArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += raw[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function applyBlockAttrLine(meta: PendingMeta, inner: string): void {
  meta.attrsRaw = inner;
  const parts = splitAttrArgs(inner);
  const positional: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(part.slice(0, eq).trim())) {
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      if (k === "cols") meta.cols = parseColsCount(v);
      else if (k === "start") {
        const n = Number(v.replace(/^["']|["']$/g, ""));
        if (Number.isInteger(n) && n >= 1 && n <= LIST_NUMBER_LIMIT) meta.start = n;
      } else if (k === "options" || k === "opts") {
        const opts = v.split(",").map((x) => x.trim().toLowerCase());
        if (opts.includes("header")) meta.hasHeaderOption = true;
        if (opts.includes("noheader")) meta.noHeaderOption = true;
      }
      continue;
    }
    positional.push(part);
  }
  const first = positional[0] ?? "";
  if (first) {
    // Strip shorthand options like %header, roles .role, ids #id
    if (first.includes("%header")) meta.hasHeaderOption = true;
    if (first.includes("%noheader")) meta.noHeaderOption = true;
    const styleOnly = first.split(/[#.%]/)[0]!.trim();
    if (styleOnly) meta.style = styleOnly;
  }
  const upperStyle = (meta.style ?? "").toUpperCase();
  if (meta.style === "source" || meta.style === "listing") {
    meta.lang = (positional[1] ?? "").trim() || null;
  } else if (meta.style && ["mermaid", "plantuml", "dot", "graphviz", "d2"].includes(meta.style.toLowerCase())) {
    meta.lang = meta.style.toLowerCase();
  } else if (meta.style === "quote" || meta.style === "verse") {
    meta.quoteAuthor = (positional[1] ?? "").trim() || null;
    meta.quoteSource = (positional[2] ?? "").trim() || null;
  } else if (ADMONITIONS[upperStyle]) {
    meta.style = upperStyle;
  }
}

function resolveImageTarget(rawTarget: string, attrs: Map<string, string>): string {
  const src = expandAttrs(rawTarget.trim(), attrs);
  const dir = (attrs.get("imagesdir") ?? "").trim();
  if (!dir || !src) return src;
  // Relative target only: skip absolute paths, Windows drives, protocol-relative, and scheme URIs
  if (/^(?:\/|[A-Za-z]:[\\/]|[A-Za-z][A-Za-z0-9+.-]*:)/.test(src)) return src;
  return `${dir.replace(/\/+$/, "")}/${src.replace(/^\/+/, "")}`;
}

function makeLinkNode(
  target: string,
  labelText: string | null,
  attrs: Map<string, string>,
  depth: number,
  fallbackDisplay?: string,
): InlineNode {
  const resolved = expandAttrs(target.trim(), attrs);
  const trimmedLabel = labelText !== null ? labelText.trim() : "";
  const label: InlineNode[] = trimmedLabel !== ""
    ? parseAsciidocInline(trimmedLabel, attrs, depth + 1, false)
    : [{ type: "text" as const, value: fallbackDisplay ?? resolved }];

  const safe = safeMarkdownHref(resolved);
  if (safe !== null) return { type: "link", href: safe, children: label };

  const fileNode = markdownFileNode(resolved, label);
  if (fileNode !== null) return fileNode;

  return label.length === 1 ? label[0]! : { type: "text", value: trimmedLabel || fallbackDisplay || resolved };
}

function parseImageWidth(attrList: string): { alt: string; width?: number } {
  const parts = splitAttrArgs(attrList);
  const alt = (parts[0] ?? "").trim();
  let width: number | undefined;
  for (let i = 1; i < parts.length; i += 1) {
    const p = parts[i]!;
    if (i === 1 && /^\d+$/.test(p)) {
      width = Number(p);
    } else if (/^width\s*=\s*(\d+)$/i.test(p)) {
      width = Number(/^width\s*=\s*(\d+)$/i.exec(p)![1]);
    }
  }
  return width !== undefined && width > 0 ? { alt, width } : { alt };
}

const MAX_INLINE_DEPTH = 10;

export function parseAsciidocInline(raw: string, attrs: Map<string, string> = new Map(), depth = 0, allowLinks = true): InlineNode[] {
  const text = expandAttrs(raw, attrs);
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) return [{ type: "text", value: text }];

  const nodes: InlineNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain) {
      nodes.push({ type: "text", value: plain });
      plain = "";
    }
  };

  let i = 0;
  while (i < text.length) {
    // Backslash escape for formatting characters
    if (text[i] === "\\" && i + 1 < text.length && "*_`+\\<[{".includes(text[i + 1]!)) {
      plain += text[i + 1]!;
      i += 2;
      continue;
    }

    // Inline math: latexmath:[...] or stem:[...]
    if (text.startsWith("latexmath:[", i) || text.startsWith("stem:[", i)) {
      const openIdx = text.indexOf("[", i);
      const closeIdx = text.indexOf("]", openIdx + 1);
      if (closeIdx !== -1) {
        flush();
        nodes.push({ type: "math", value: text.slice(openIdx + 1, closeIdx) });
        i = closeIdx + 1;
        continue;
      }
    }

    // Inline image: image:src[alt,width]
    if (text.startsWith("image:", i) && text[i + 6] !== ":") {
      const m = /^image:([^\s[\]]+)\[([^\]]*)\]/.exec(text.slice(i));
      if (m !== null) {
        flush();
        const src = resolveImageTarget(m[1]!, attrs);
        const { alt, width } = parseImageWidth(m[2]!);
        const fallback: InlineNode[] = [{ type: "text", value: alt || src }];
        nodes.push({ type: "image", src, alt, fallback, ...(width !== undefined ? { width } : {}) });
        i += m[0].length;
        continue;
      }
    }

    // link:target[label] or mailto:addr[label] or xref:target[label]
    if (allowLinks && (text.startsWith("link:", i) || text.startsWith("xref:", i) || text.startsWith("mailto:", i))) {
      const m = /^(link|xref|mailto):([^\s[\]]+)\[([^\]]*)\]/.exec(text.slice(i));
      if (m !== null) {
        flush();
        const kind = m[1]!;
        const rawTarget = m[2]!;
        const rawLabel = m[3]!;
        if (kind === "mailto") {
          const labelPart = splitAttrArgs(rawLabel)[0] ?? "";
          nodes.push(makeLinkNode(`mailto:${rawTarget}`, labelPart || null, attrs, depth, rawTarget));
        } else if (kind === "xref") {
          const filePart = rawTarget.split("#")[0]!;
          if (/\.[a-z0-9]+$/i.test(filePart)) {
            nodes.push(makeLinkNode(filePart, rawLabel.trim() ? rawLabel : null, attrs, depth, rawTarget));
          } else {
            const display = rawLabel.trim() || rawTarget.replace(/^#/, "");
            nodes.push(...parseAsciidocInline(display, attrs, depth + 1, allowLinks));
          }
        } else {
          // Strip window/role attributes from link label (e.g. `Label,window=_blank`)
          const labelPart = splitAttrArgs(rawLabel)[0] ?? "";
          nodes.push(makeLinkNode(rawTarget, labelPart || null, attrs, depth));
        }
        i += m[0].length;
        continue;
      }
    }

    // Internal cross-reference <<id,label>> or <<id>>
    if (text[i] === "<" && text[i + 1] === "<") {
      const end = text.indexOf(">>", i + 2);
      if (end !== -1 && end > i + 2) {
        const inner = text.slice(i + 2, end);
        const comma = inner.indexOf(",");
        const display = (comma !== -1 ? inner.slice(comma + 1) : inner).trim();
        flush();
        nodes.push(...parseAsciidocInline(display, attrs, depth + 1, allowLinks));
        i = end + 2;
        continue;
      }
    }

    // URL with optional [label]: https://example.com[My Link] or bare https://example.com
    if (allowLinks && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
      const mBracket = /^(https?:\/\/[^\s[\]<>]+)\[([^\]]*)\]/.exec(text.slice(i));
      if (mBracket !== null) {
        flush();
        const url = mBracket[1]!;
        const labelPart = splitAttrArgs(mBracket[2]!)[0] ?? "";
        nodes.push(makeLinkNode(url, labelPart || null, attrs, depth));
        i += mBracket[0].length;
        continue;
      }
      const mBare = /^https?:\/\/[^\s<>)\]]+/.exec(text.slice(i));
      if (mBare !== null) {
        const cleanUrl = trimUrl(mBare[0]);
        if (cleanUrl.length > 8) {
          flush();
          nodes.push(makeLinkNode(cleanUrl, null, attrs, depth));
          i += cleanUrl.length;
          continue;
        }
      }
    }

    // Inline code: ``...`` or `...` or +...+ (passthrough monospace)
    if (text[i] === "`") {
      const doubled = text[i + 1] === "`";
      const delim = doubled ? "``" : "`";
      const end = text.indexOf(delim, i + delim.length);
      if (end !== -1 && end > i + delim.length) {
        flush();
        nodes.push({ type: "code", value: text.slice(i + delim.length, end) });
        i = end + delim.length;
        continue;
      }
    }
    if (text[i] === "+" && (i === 0 || /[\s([{,;:–—-]/.test(text[i - 1]!))) {
      const end = text.indexOf("+", i + 1);
      if (end !== -1 && end > i + 1 && !text.slice(i + 1, end).startsWith(" ") && !text.slice(i + 1, end).endsWith(" ")) {
        flush();
        nodes.push({ type: "code", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Strikethrough: [.line-through]#text#
    if (text.startsWith("[.line-through]#", i)) {
      const end = text.indexOf("#", i + 16);
      if (end !== -1 && end > i + 16) {
        flush();
        nodes.push({ type: "del", children: parseAsciidocInline(text.slice(i + 16, end), attrs, depth + 1) });
        i = end + 1;
        continue;
      }
    }

    // Bold: **text** (unconstrained) or *text* (constrained)
    if (text[i] === "*") {
      if (text[i + 1] === "*") {
        const end = text.indexOf("**", i + 2);
        if (end !== -1 && end > i + 2) {
          flush();
          nodes.push({ type: "strong", children: parseAsciidocInline(text.slice(i + 2, end), attrs, depth + 1) });
          i = end + 2;
          continue;
        }
      } else if (i === 0 || /[\s([{«"':;,—–-]/.test(text[i - 1]!)) {
        const end = findConstrainedClose(text, i + 1, "*");
        if (end !== -1) {
          flush();
          nodes.push({ type: "strong", children: parseAsciidocInline(text.slice(i + 1, end), attrs, depth + 1) });
          i = end + 1;
          continue;
        }
      }
    }

    // Italic: __text__ (unconstrained) or _text_ (constrained)
    if (text[i] === "_") {
      if (text[i + 1] === "_") {
        const end = text.indexOf("__", i + 2);
        if (end !== -1 && end > i + 2) {
          flush();
          nodes.push({ type: "em", children: parseAsciidocInline(text.slice(i + 2, end), attrs, depth + 1) });
          i = end + 2;
          continue;
        }
      } else if (i === 0 || /[\s([{«"':;,—–-]/.test(text[i - 1]!)) {
        const end = findConstrainedClose(text, i + 1, "_");
        if (end !== -1) {
          flush();
          nodes.push({ type: "em", children: parseAsciidocInline(text.slice(i + 1, end), attrs, depth + 1) });
          i = end + 1;
          continue;
        }
      }
    }

    plain += text[i]!;
    i += 1;
  }

  flush();
  return nodes;
}

function findConstrainedClose(text: string, start: number, marker: string): number {
  if (start >= text.length || /\s/.test(text[start]!)) return -1;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (text[i] === marker && !/\s/.test(text[i - 1]!)) {
      const after = text[i + 1];
      if (after === undefined || /[\s.,:;!?)}\]"»'—–-]/.test(after)) {
        return i;
      }
    }
  }
  return -1;
}

function isDelimLine(line: string, ch: string): boolean {
  const t = line.trim();
  if (t.length < 4) return false;
  for (let i = 0; i < t.length; i += 1) {
    if (t[i] !== ch) return false;
  }
  return true;
}

function isBlockTitleLine(line: string): boolean {
  return /^\.(?!\.|\s)\S/.test(line);
}

function isAttrLine(line: string): boolean {
  return /^\[[^[\]]+\]\s*$/.test(line) && !/^\[\[.+\]\]\s*$/.test(line);
}

function isAnchorLine(line: string): boolean {
  return /^\[\[.+\]\]\s*$/.test(line);
}

function parseTableBlock(
  lines: string[],
  startIdx: number,
  meta: PendingMeta,
  attrs: Map<string, string>,
): { block: MarkdownBlock; next: number } {
  let i = startIdx + 1;
  const rawLines: string[] = [];
  while (i < lines.length && lines[i]!.trim() !== "|===") {
    rawLines.push(lines[i]!);
    i += 1;
  }
  const next = i < lines.length ? i + 1 : i;

  // Group cells into rows.
  // Case 1: first non-empty line has multiple `|` cells on one line -> determines column count unless cols attr is set.
  let cols = meta.cols;
  let explicitHeader = meta.hasHeaderOption;
  const noHeader = meta.noHeaderOption;

  // Check if first non-empty line is followed by a blank line (AsciiDoc implicit header convention)
  const firstNonEmpty = rawLines.findIndex((l) => l.trim() !== "");
  if (firstNonEmpty === -1) {
    return { block: { type: "table", header: [], rows: [] }, next };
  }
  if (!noHeader && firstNonEmpty + 1 < rawLines.length && rawLines[firstNonEmpty + 1]!.trim() === "") {
    explicitHeader = true;
  }

  // Split cells using unescaped `|`
  const cells: string[] = [];
  const rowBreaks = new Set<number>();
  let currentCell: string | null = null;

  const commitCell = () => {
    if (currentCell !== null) {
      cells.push(currentCell.trim());
      currentCell = null;
    }
  };

  for (let r = firstNonEmpty; r < rawLines.length; r += 1) {
    const line = rawLines[r]!;
    if (line.trim() === "") {
      commitCell();
      if (cells.length > 0) rowBreaks.add(cells.length);
      continue;
    }
    if (line.trimStart().startsWith("//")) continue;

    // Split on cell separators `|` (optional span/style prefix before `|` at start of cell like `2+|`, `a|`, `>s|`)
    const parts = splitTableLine(line);
    if (parts.length === 0) {
      if (currentCell !== null) currentCell += "\n" + line.trim();
      continue;
    }
    if (line.trimStart().startsWith("|") || /^[0-9.+*<>^aehlmsd]+\|/.test(line.trimStart())) {
      commitCell();
      for (let k = 0; k < parts.length; k += 1) {
        if (k < parts.length - 1) {
          cells.push(parts[k]!.trim());
        } else {
          currentCell = parts[k]!;
        }
      }
      if (cols === null && parts.length > 1) {
        cols = parts.length;
      }
    } else if (currentCell !== null) {
      // Continuation line of previous cell (or inline `|` cells on same line)
      currentCell += " " + parts[0]!.trim();
      for (let k = 1; k < parts.length; k += 1) {
        commitCell();
        currentCell = parts[k]!;
      }
    } else {
      currentCell = parts[0]!;
      for (let k = 1; k < parts.length; k += 1) {
        commitCell();
        currentCell = parts[k]!;
      }
    }
  }
  commitCell();

  if (cells.length === 0) {
    return { block: { type: "table", header: [], rows: [] }, next };
  }

  // Infer column count if not yet known (from first blank-line break, or 1)
  if (cols === null) {
    const sortedBreaks = [...rowBreaks].filter((b) => b > 0).sort((a, b) => a - b);
    cols = sortedBreaks[0] ?? 1;
  }
  const width = Math.max(1, cols);
  const allRows: InlineNode[][][] = [];
  for (let idx = 0; idx < cells.length; idx += width) {
    const slice = cells.slice(idx, idx + width);
    while (slice.length < width) slice.push("");
    allRows.push(slice.map((cellText) => parseAsciidocInline(cellText.replace(/\s*\n\s*/g, " "), attrs)));
  }

  const useHeader = !noHeader && explicitHeader;
  const header = useHeader ? allRows[0]! : [];
  const rows = useHeader ? allRows.slice(1) : allRows;
  return { block: { type: "table", header, rows }, next };
}

function splitTableLine(line: string): string[] {
  const trimmed = line.trim();
  // Match leading cell prefix like `|`, `2+|`, `a|`, `.2+|`
  const lead = /^(?:[0-9.+*<>^aehlmsd]*)\|(.*)$/.exec(trimmed);
  const rest = lead !== null ? lead[1]! : trimmed;
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (ch === "\\" && rest[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      // Check if preceded by cell specifier right after space (e.g. ` 2+|`, ` a|`)
      const spec = /\s+([0-9.+*<>^aehlmsd]+)$/.exec(cur);
      if (spec !== null) {
        cells.push(cur.slice(0, spec.index));
      } else {
        cells.push(cur);
      }
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  return cells;
}

interface ParsedListItemLine {
  ordered: boolean;
  depth: number;
  checked?: boolean;
  start?: number;
  text: string;
}

function matchListLine(line: string): ParsedListItemLine | null {
  const u = /^\s*(\*{1,6}|-)\s+(.*)$/.exec(line);
  if (u !== null) {
    const marker = u[1]!;
    const depth = marker === "-" ? 1 : marker.length;
    let text = u[2]!;
    let checked: boolean | undefined;
    const chk = /^\[([ xX*])\]\s+(.*)$/.exec(text);
    if (chk !== null) {
      checked = chk[1] !== " ";
      text = chk[2]!;
    }
    return { ordered: false, depth, text, ...(checked !== undefined ? { checked } : {}) };
  }
  const o = /^\s*(\.{1,6})\s+(.*)$/.exec(line);
  if (o !== null) {
    return { ordered: true, depth: o[1]!.length, text: o[2]! };
  }
  const num = /^\s*(\d+)\.\s+(.*)$/.exec(line);
  if (num !== null) {
    const start = Number(num[1]);
    return {
      ordered: true,
      depth: 1,
      text: num[2]!,
      ...(Number.isInteger(start) && start >= 1 && start <= LIST_NUMBER_LIMIT ? { start } : {}),
    };
  }
  return null;
}

function matchDescriptionLine(line: string): { term: string; desc: string } | null {
  const m = /^([^:\s][^:]*?):{2,4}(?:\s+(.*))?$/.exec(line);
  if (m === null) return null;
  if (m[1]!.includes("://") || m[1]!.startsWith("image") || m[1]!.startsWith("include")) return null;
  return { term: m[1]!.trim(), desc: (m[2] ?? "").trim() };
}

function parseListBlock(
  lines: string[],
  startIdx: number,
  attrs: Map<string, string>,
  minDepth: number,
  ordered: boolean,
  explicitStart?: number,
): { block: ListBlock; next: number } {
  const items: ListItem[] = [];
  let firstItemStart: number | undefined;
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      // Peek ahead: if next non-blank line continues same or deeper list, keep going
      let look = i + 1;
      while (look < lines.length && lines[look]!.trim() === "") look += 1;
      const ahead = look < lines.length ? matchListLine(lines[look]!) : null;
      if (ahead !== null && ahead.depth >= minDepth && (ahead.depth > minDepth || ahead.ordered === ordered)) {
        i = look;
        continue;
      }
      break;
    }
    const m = matchListLine(line);
    if (m === null) break;
    if (m.depth < minDepth) break;
    if (m.depth === minDepth && m.ordered !== ordered) break;

    if (m.depth > minDepth) {
      const nested = parseListBlock(lines, i, attrs, m.depth, m.ordered);
      if (items.length > 0) {
        const prev = items[items.length - 1]!;
        prev.blocks = [...(prev.blocks ?? []), nested.block];
      } else {
        items.push({ content: [], blocks: [nested.block] });
      }
      i = nested.next;
      continue;
    }

    if (ordered && items.length === 0 && m.start !== undefined) {
      firstItemStart = m.start;
    }

    // Consume item text + wrapped continuation lines
    const itemLines = [m.text];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i]!;
      const trimmed = nextLine.trim();
      if (trimmed === "" || trimmed === "+" || matchListLine(nextLine) !== null || isDelimLine(nextLine, "-") || isDelimLine(nextLine, "=") || trimmed === "|===" || /^={1,6}\s+/.test(nextLine) || isAttrLine(nextLine) || isBlockTitleLine(nextLine)) {
        break;
      }
      if (trimmed.startsWith("//")) {
        i += 1;
        continue;
      }
      itemLines.push(trimmed);
      i += 1;
    }

    const item: ListItem = {
      content: parseAsciidocInline(itemLines.join(" "), attrs),
      ...(m.checked !== undefined ? { checked: m.checked } : {}),
    };

    // Handle AsciiDoc `+` list continuation (attaches following block to this item)
    while (i < lines.length && lines[i]!.trim() === "+") {
      i += 1;
      const attached = parseSingleBlock(lines, i, attrs, 1);
      if (attached.blocks.length > 0) {
        item.blocks = [...(item.blocks ?? []), ...attached.blocks];
      }
      i = attached.next;
    }

    items.push(item);
  }

  const start = ordered ? (explicitStart ?? firstItemStart) : undefined;
  return {
    block: {
      type: "list",
      ordered,
      ...(start !== undefined && start !== 1 ? { start } : {}),
      items,
    },
    next: i,
  };
}

function makeTitleBlock(title: string, attrs: Map<string, string>): MarkdownBlock {
  return {
    type: "paragraph",
    lines: [[{ type: "strong", children: parseAsciidocInline(title, attrs) }]],
  };
}

function makeAdmonitionBlock(kind: string, innerBlocks: MarkdownBlock[]): MarkdownBlock {
  const prefix: InlineNode[] = [{ type: "strong", children: [{ type: "text", value: `${kind}: ` }] }];
  if (innerBlocks.length > 0 && innerBlocks[0]!.type === "paragraph" && innerBlocks[0]!.lines.length > 0) {
    const first = innerBlocks[0]!;
    const updated: MarkdownBlock = {
      ...first,
      lines: [[...prefix, ...first.lines[0]!], ...first.lines.slice(1)],
    };
    return { type: "blockquote", blocks: [updated, ...innerBlocks.slice(1)] };
  }
  return {
    type: "blockquote",
    blocks: [{ type: "paragraph", lines: [prefix] }, ...innerBlocks],
  };
}

function startsSpecialBlock(line: string): boolean {
  const t = line.trim();
  return t === ""
    || t.startsWith("//")
    || /^={1,6}\s+/.test(line)
    || t === "'''"
    || t === "|==="
    || isDelimLine(line, "-")
    || isDelimLine(line, ".")
    || isDelimLine(line, "=")
    || isDelimLine(line, "_")
    || isDelimLine(line, "*")
    || isDelimLine(line, "+")
    || isDelimLine(line, "/")
    || /^:!?[A-Za-z0-9_][A-Za-z0-9_-]*!?:/.test(t)
    || isAttrLine(line)
    || isAnchorLine(line)
    || isBlockTitleLine(line)
    || /^image::/.test(t)
    || /^include::/.test(t)
    || /^(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION):\s+/.test(t)
    || matchListLine(line) !== null
    || matchDescriptionLine(line) !== null;
}

const MAX_NEST_DEPTH = 6;

function parseSingleBlock(
  lines: string[],
  startIdx: number,
  attrs: Map<string, string>,
  depth: number,
): { blocks: MarkdownBlock[]; next: number } {
  let i = startIdx;
  const meta = EMPTY_META();

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      if (hasMeta(meta)) break;
      i += 1;
      continue;
    }
    if (isDelimLine(line, "/")) {
      i += 1;
      while (i < lines.length && !isDelimLine(lines[i]!, "/")) i += 1;
      if (i < lines.length) i += 1;
      continue;
    }
    if (trimmed.startsWith("//")) {
      i += 1;
      continue;
    }
    // Attribute entry `:name: value` or `:!name:`
    const attrDef = /^:(!?)([A-Za-z0-9_][A-Za-z0-9_-]*)(!?):\s*(.*)$/.exec(trimmed);
    if (attrDef !== null) {
      if (attrDef[1] === "!" || attrDef[3] === "!") attrs.delete(attrDef[2]!);
      else attrs.set(attrDef[2]!, expandAttrs(attrDef[4]!.trim(), attrs));
      i += 1;
      continue;
    }
    if (isAnchorLine(line)) {
      i += 1;
      continue;
    }
    if (isBlockTitleLine(line)) {
      meta.title = trimmed.slice(1).trim();
      i += 1;
      continue;
    }
    if (isAttrLine(line)) {
      applyBlockAttrLine(meta, trimmed.slice(1, -1));
      i += 1;
      continue;
    }
    break;
  }

  if (i >= lines.length) return { blocks: [], next: i };
  const line = lines[i]!;
  const trimmed = line.trim();
  const out: MarkdownBlock[] = [];

  // Heading: `= Title` .. `====== Level 6`
  const h = /^(={1,6})\s+(.+?)(?:\s+=+)?\s*$/.exec(trimmed);
  if (h !== null) {
    const level = h[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
    out.push({ type: "heading", level, content: parseAsciidocInline(h[2]!, attrs) });
    return { blocks: out, next: i + 1 };
  }

  // Thematic break
  if (trimmed === "'''") {
    out.push({ type: "hr" });
    return { blocks: out, next: i + 1 };
  }

  // Block image: image::path[alt,width]
  const img = /^image::([^\s[\]]+)\[([^\]]*)\]\s*$/.exec(trimmed);
  if (img !== null) {
    if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
    const src = resolveImageTarget(img[1]!, attrs);
    const { alt, width } = parseImageWidth(img[2]!);
    const fallback: InlineNode[] = [{ type: "text", value: alt || src }];
    out.push({
      type: "paragraph",
      lines: [[{ type: "image", src, alt, fallback, ...(width !== undefined ? { width } : {}) }]],
    });
    return { blocks: out, next: i + 1 };
  }

  // Safe handling of include:: directives (render as clickable file reference without reading files)
  const inc = /^include::([^\s[\]]+)\[([^\]]*)\]\s*$/.exec(trimmed);
  if (inc !== null) {
    const incPath = expandAttrs(inc[1]!, attrs);
    const link = makeLinkNode(incPath, `include::${incPath}[]`, attrs, 0);
    out.push({ type: "paragraph", lines: [[link]] });
    return { blocks: out, next: i + 1 };
  }

  // Table block: `|===`
  if (trimmed === "|===") {
    if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
    const parsed = parseTableBlock(lines, i, meta, attrs);
    out.push(parsed.block);
    return { blocks: out, next: parsed.next };
  }

  // Delimited verbatim blocks: `----` (listing/source), `....` (literal), `++++` (passthrough, safely shown as code)
  for (const ch of ["-", ".", "+"] as const) {
    if (isDelimLine(line, ch)) {
      const fenceLen = trimmed.length;
      if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i]!.trim().length === fenceLen && isDelimLine(lines[i]!, ch))) {
        body.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const lang = ch === "-" ? (meta.lang ?? "") : "";
      if (meta.style === "stem" || meta.style === "latexmath") {
        out.push({ type: "math", value: body.join("\n").trim() });
      } else {
        out.push({ type: "code", language: lang, value: body.join("\n") });
      }
      return { blocks: out, next: i };
    }
  }

  // Delimited compound blocks: `====` (example/admonition), `____` (quote), `****` (sidebar)
  for (const ch of ["=", "_", "*"] as const) {
    if (isDelimLine(line, ch)) {
      const fenceLen = trimmed.length;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i]!.trim().length === fenceLen && isDelimLine(lines[i]!, ch))) {
        body.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const inner = depth < MAX_NEST_DEPTH
        ? parseAsciidocBlocks(body, attrs, depth + 1)
        : [{ type: "paragraph" as const, lines: body.filter((l) => l.trim() !== "").map((l) => parseAsciidocInline(l, attrs)) }];
      if (meta.title) inner.unshift(makeTitleBlock(meta.title, attrs));
      if (ch === "_" && (meta.quoteAuthor || meta.quoteSource)) {
        const cite = [meta.quoteAuthor, meta.quoteSource].filter(Boolean).join(", ");
        inner.push({ type: "paragraph", lines: [[{ type: "em", children: [{ type: "text", value: `\u2014 ${cite}` }] }]] });
      }
      const adm = meta.style ? ADMONITIONS[meta.style.toUpperCase()] : undefined;
      out.push(adm ? makeAdmonitionBlock(adm, inner) : { type: "blockquote", blocks: inner });
      return { blocks: out, next: i };
    }
  }

  // Single-paragraph admonition: `NOTE: text`
  const admLine = /^(NOTE|TIP|IMPORTANT|WARNING|CAUTION):\s+(.*)$/.exec(trimmed);
  if (admLine !== null) {
    const paraLines = [admLine[2]!];
    i += 1;
    while (i < lines.length && !startsSpecialBlock(lines[i]!)) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    const para: MarkdownBlock = { type: "paragraph", lines: [parseAsciidocInline(paraLines.join(" "), attrs)] };
    out.push(makeAdmonitionBlock(admLine[1]!, [para]));
    return { blocks: out, next: i };
  }

  // Unordered or ordered list
  const listStart = matchListLine(line);
  if (listStart !== null) {
    if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
    const parsed = parseListBlock(lines, i, attrs, listStart.depth, listStart.ordered, meta.start ?? undefined);
    out.push(parsed.block);
    return { blocks: out, next: parsed.next };
  }

  // Description list (`term:: description`)
  const descStart = matchDescriptionLine(line);
  if (descStart !== null) {
    if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
    const items: ListItem[] = [];
    while (i < lines.length) {
      const dm = matchDescriptionLine(lines[i]!);
      if (dm === null) break;
      const descParts = dm.desc ? [dm.desc] : [];
      i += 1;
      while (i < lines.length && !startsSpecialBlock(lines[i]!)) {
        descParts.push(lines[i]!.trim());
        i += 1;
      }
      const termNodes: InlineNode[] = [{ type: "strong", children: parseAsciidocInline(dm.term, attrs) }];
      const descNodes = descParts.length > 0
        ? [{ type: "text" as const, value: " — " }, ...parseAsciidocInline(descParts.join(" "), attrs)]
        : [];
      items.push({ content: [...termNodes, ...descNodes] });
      while (i < lines.length && lines[i]!.trim() === "") i += 1;
      if (i < lines.length && matchDescriptionLine(lines[i]!) === null) break;
    }
    out.push({ type: "list", ordered: false, items });
    return { blocks: out, next: i };
  }

  // Plain paragraph (or admonition/quote/source paragraph controlled by preceding `[NOTE]` / `[source,lang]`)
  const paraLines: string[] = [];
  while (i < lines.length && !startsSpecialBlock(lines[i]!)) {
    paraLines.push(lines[i]!);
    i += 1;
  }
  if (paraLines.length === 0) {
    return { blocks: [], next: i + 1 };
  }

  if (meta.title) out.push(makeTitleBlock(meta.title, attrs));
  if (meta.style === "source" || meta.style === "listing") {
    out.push({ type: "code", language: meta.lang ?? "", value: paraLines.join("\n") });
    return { blocks: out, next: i };
  }
  const renderedLines: InlineNode[][] = [];
  let buf: string[] = [];
  const flushParaLine = () => {
    if (buf.length > 0) {
      renderedLines.push(parseAsciidocInline(buf.join(" "), attrs));
      buf = [];
    }
  };
  for (const pl of paraLines) {
    if (pl.endsWith(" +")) {
      buf.push(pl.slice(0, -2).trim());
      flushParaLine();
    } else {
      buf.push(pl.trim());
    }
  }
  flushParaLine();

  const paraBlock: MarkdownBlock = { type: "paragraph", lines: renderedLines };
  const adm = meta.style ? ADMONITIONS[meta.style.toUpperCase()] : undefined;
  if (adm) {
    out.push(makeAdmonitionBlock(adm, [paraBlock]));
  } else if (meta.style === "quote") {
    const qBlocks: MarkdownBlock[] = [paraBlock];
    if (meta.quoteAuthor || meta.quoteSource) {
      const cite = [meta.quoteAuthor, meta.quoteSource].filter(Boolean).join(", ");
      qBlocks.push({ type: "paragraph", lines: [[{ type: "em", children: [{ type: "text", value: `\u2014 ${cite}` }] }]] });
    }
    out.push({ type: "blockquote", blocks: qBlocks });
  } else {
    out.push(paraBlock);
  }
  return { blocks: out, next: i };
}

function parseAsciidocBlocks(lines: string[], attrs: Map<string, string>, depth: number): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const prev = i;
    const step = parseSingleBlock(lines, i, attrs, depth);
    blocks.push(...step.blocks);
    i = step.next > prev ? step.next : prev + 1;
  }
  return blocks;
}

export function parseAsciidoc(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const attrs = new Map<string, string>();
  return parseAsciidocBlocks(lines, attrs, 0);
}

export function previewAsciidocBlocks(text: string): MarkdownBlock[] | null {
  const blocks = parseAsciidoc(text);
  return previewElements(blocks) > PREVIEW_ELEMENT_LIMIT ? null : blocks;
}
