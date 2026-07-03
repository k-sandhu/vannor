/** A tiny, dependency-free Markdown → React renderer for assistant answers.
 *
 *  Why hand-rolled (issue: assistant chat doesn't format Markdown): the LLM
 *  replies in Markdown (headings, **bold**, lists, `code`, fenced blocks,
 *  tables), but the panel rendered them as raw text. This repo deliberately
 *  avoids UI dependencies (icons/charts are hand-rolled — see apps/analyst_ui
 *  CLAUDE.md), and for a security-sensitive AML console we never want to hand
 *  model output to `dangerouslySetInnerHTML`. So this builds **real React
 *  elements** — text is escaped by React, only a known-safe set of tags is ever
 *  produced, and link hrefs are scheme-checked — which is XSS-safe by construction.
 *
 *  It supports the subset an assistant actually emits: ATX headings, fenced and
 *  inline code, unordered/ordered lists (nested), blockquotes, GFM tables,
 *  thematic breaks, paragraphs with soft line breaks, and inline emphasis,
 *  strikethrough and links. It is intentionally lenient and never throws — a
 *  half-streamed token just renders as literal text until its closer arrives.
 *
 *  Plain-text runs are handed to an optional `linkify` callback so the panel can
 *  keep turning record refs the assistant looked up (e.g. `CASE-1`) into jumps
 *  (`linkifyRefs`, issue #195) — emphasis and list text stay clickable too. */
import { Fragment, isValidElement, type ReactElement, type ReactNode } from "react";

/** Turn a run of plain text into nodes (e.g. linkified record refs). `key` is a
 *  stable prefix the caller can use for any elements it returns. */
export type Linkify = (text: string, key: string) => ReactNode;

const passthrough: Linkify = (text) => text;

interface Ctx {
  linkify: Linkify;
  /** Monotonic key source so sibling nodes get stable, unique React keys. */
  n: number;
}

const key = (ctx: Ctx, prefix: string) => `${prefix}-${ctx.n++}`;

/** Render a Markdown string to React nodes. Never throws: on any unexpected
 *  input it falls back to the linkified raw text so the answer is never lost. */
export function renderMarkdown(src: string, linkify: Linkify = passthrough): ReactNode {
  if (!src) return null;
  const ctx: Ctx = { linkify, n: 0 };
  try {
    return (
      <div className="md">{renderBlocks(src.replace(/\r\n?/g, "\n").split("\n"), ctx)}</div>
    );
  } catch {
    return <div className="md">{linkify(src, "md-fallback")}</div>;
  }
}

// --- block grammar -----------------------------------------------------------

const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TABLE_DELIM_RE = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/;

function isBlank(line: string): boolean {
  return /^\s*$/.test(line);
}

function listMatch(line: string): RegExpMatchArray | null {
  return UL_RE.exec(line) ?? OL_RE.exec(line);
}

/** Parse a block of lines into React nodes. Recurses for list-item and
 *  blockquote content, which is itself Markdown. */
function renderBlocks(lines: string[], ctx: Ctx): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (isBlank(line)) {
      i++;
      continue;
    }

    // Fenced code — content is literal, so capture until the closing fence.
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2];
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker}{${fence[1].length},}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // consume the closing fence (or EOF)
      out.push(
        <pre key={key(ctx, "pre")} className="md-pre">
          <code className={lang ? `md-code-block lang-${lang}` : "md-code-block"}>
            {body.join("\n")}
          </code>
        </pre>,
      );
      continue;
    }

    // Thematic break.
    if (HR_RE.test(line)) {
      out.push(<hr key={key(ctx, "hr")} className="md-hr" />);
      i++;
      continue;
    }

    // ATX heading.
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      const Tag = `h${Math.min(level + 1, 6)}` as "h2" | "h3" | "h4" | "h5" | "h6";
      out.push(
        <Tag key={key(ctx, "h")} className={`md-h md-h${level}`}>
          {renderInline(heading[2], ctx)}
        </Tag>,
      );
      i++;
      continue;
    }

    // Blockquote — gather the marked run and render its inner Markdown.
    if (BLOCKQUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i])) {
        inner.push(lines[i].replace(BLOCKQUOTE_RE, "$1"));
        i++;
      }
      out.push(
        <blockquote key={key(ctx, "bq")} className="md-quote">
          {renderBlocks(inner, ctx)}
        </blockquote>,
      );
      continue;
    }

    // GFM table — a header row followed by a delimiter row.
    if (line.includes("|") && i + 1 < lines.length && TABLE_DELIM_RE.test(lines[i + 1])) {
      const table = renderTable(lines, i, ctx);
      out.push(table.node);
      i = table.next;
      continue;
    }

    // List (ordered or unordered, possibly nested).
    if (listMatch(line)) {
      const collected = collectList(lines, i);
      out.push(renderList(collected.lines, ctx));
      i = collected.next;
      continue;
    }

    // Paragraph — consume until a blank line or the start of another block.
    const para: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) {
      para.push(lines[i]);
      i++;
    }
    out.push(
      <p key={key(ctx, "p")} className="md-p">
        {renderInline(para.join("\n"), ctx)}
      </p>,
    );
  }

  return out;
}

/** Does line `i` begin a non-paragraph block? Keeps paragraphs from swallowing a
 *  following heading/list/quote/fence/table/rule that isn't separated by a blank. */
function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i];
  return (
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    FENCE_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    listMatch(line) !== null ||
    (line.includes("|") && i + 1 < lines.length && TABLE_DELIM_RE.test(lines[i + 1]))
  );
}

/** Gather the maximal run of lines that belong to a list starting at `start`:
 *  item lines, indented continuation/nested lines, and single interior blanks. */
function collectList(lines: string[], start: number): { lines: string[]; next: number } {
  const out: string[] = [lines[start]];
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (listMatch(line) || /^\s+\S/.test(line)) {
      out.push(line);
      i++;
      continue;
    }
    // A single blank line continues the list only if real list content follows.
    if (isBlank(line) && i + 1 < lines.length && (listMatch(lines[i + 1]) || /^\s+\S/.test(lines[i + 1]))) {
      out.push(line);
      i++;
      continue;
    }
    break;
  }
  return { lines: out, next: i };
}

/** Render a collected list. Items are split at the shallowest indent; deeper
 *  lines are dedented and parsed recursively, so nested lists just work. */
function renderList(lines: string[], ctx: Ctx): ReactNode {
  const baseIndent = (listMatch(lines[0]) as RegExpMatchArray)[1].length;
  const ordered = OL_RE.test(lines[0]);

  const items: string[][] = [];
  for (const line of lines) {
    const m = listMatch(line);
    if (m && m[1].length === baseIndent) {
      items.push([m[3]]); // text after the marker starts the item
    } else if (items.length > 0) {
      // Continuation / nested line — strip one list level of indentation.
      items[items.length - 1].push(line.replace(new RegExp(`^ {0,${baseIndent + 2}}`), ""));
    }
  }

  const Tag = ordered ? "ol" : "ul";
  const start = ordered ? Number((OL_RE.exec(lines[0]) as RegExpMatchArray)[2]) : undefined;
  return (
    <Tag key={key(ctx, "list")} className={ordered ? "md-ol" : "md-ul"} start={start !== 1 ? start : undefined}>
      {items.map((item) => (
        <li key={key(ctx, "li")} className="md-li">
          {renderItemContent(item, ctx)}
        </li>
      ))}
    </Tag>
  );
}

/** A list item's content. A lone paragraph is unwrapped so simple items stay
 *  tight (no stray <p> margins); richer items keep their block structure. */
function renderItemContent(lines: string[], ctx: Ctx): ReactNode {
  const blocks = renderBlocks(lines, ctx);
  if (blocks.length === 1) {
    const only = blocks[0];
    if (isElementOfType(only, "p")) return only.props.children;
  }
  return blocks;
}

function isElementOfType(
  node: ReactNode,
  type: string,
): node is ReactElement<{ children?: ReactNode }> {
  return isValidElement(node) && node.type === type;
}

function renderTable(lines: string[], start: number, ctx: Ctx): { node: ReactNode; next: number } {
  const aligns = splitRow(lines[start + 1]).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return undefined;
  });
  const header = splitRow(lines[start]);

  let i = start + 2;
  const body: string[][] = [];
  while (i < lines.length && lines[i].includes("|") && !isBlank(lines[i])) {
    body.push(splitRow(lines[i]));
    i++;
  }

  const node = (
    <div key={key(ctx, "tbl")} className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {header.map((cell, c) => (
              <th key={c} style={aligns[c] ? { textAlign: aligns[c] } : undefined}>
                {renderInline(cell, ctx)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, r) => (
            <tr key={r}>
              {header.map((_, c) => (
                <td key={c} style={aligns[c] ? { textAlign: aligns[c] } : undefined}>
                  {renderInline(row[c] ?? "", ctx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return { node, next: i };
}

/** Split a `| a | b |` table row into trimmed cells, honouring `\|` escapes and
 *  dropping the empty edges from optional outer pipes. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

// --- inline grammar ----------------------------------------------------------

/** Inner content that must be non-empty and not start/end with whitespace, so a
 *  stray `*` or lone `_` (e.g. in `a * b`) doesn't open emphasis. */
const INNER = "(\\S|\\S[\\s\\S]*?\\S)";
const RULES: { re: RegExp; wrap: (inner: ReactNode, ctx: Ctx) => ReactNode; raw?: boolean }[] = [
  { re: /`([^`]+)`/y, wrap: (inner, ctx) => <code key={key(ctx, "c")} className="md-code">{inner}</code>, raw: true },
  { re: new RegExp(`\\*\\*\\*${INNER}\\*\\*\\*`, "y"), wrap: (inner, ctx) => <strong key={key(ctx, "se")}><em>{inner}</em></strong> },
  { re: new RegExp(`\\*\\*${INNER}\\*\\*`, "y"), wrap: (inner, ctx) => <strong key={key(ctx, "s")}>{inner}</strong> },
  { re: new RegExp(`__${INNER}__`, "y"), wrap: (inner, ctx) => <strong key={key(ctx, "s")}>{inner}</strong> },
  { re: new RegExp(`~~${INNER}~~`, "y"), wrap: (inner, ctx) => <del key={key(ctx, "d")} className="md-del">{inner}</del> },
  { re: new RegExp(`\\*${INNER}\\*`, "y"), wrap: (inner, ctx) => <em key={key(ctx, "e")}>{inner}</em> },
];

const UNDERSCORE_EM = new RegExp(`_${INNER}_`, "y");
// The URL accepts one level of balanced parens (e.g. `…/Foo_(bar)`, or
// `javascript:alert(1)` so the whole thing is refused cleanly without a stray `)`).
const LINK_RE = /\[([^\]]+)\]\(\s*(<[^>]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\s*\)/y;
const WORD = /[A-Za-z0-9]/;

/** Render inline Markdown. Scans char by char, matching the leftmost inline
 *  construct at each position; everything else accumulates as text and is sent
 *  through `linkify` so record refs stay clickable inside prose and emphasis. */
function renderInline(text: string, ctx: Ctx): ReactNode {
  const out: ReactNode[] = [];
  let pending = "";

  const flush = () => {
    if (!pending) return;
    out.push(<Fragment key={key(ctx, "t")}>{ctx.linkify(pending, key(ctx, "lx"))}</Fragment>);
    pending = "";
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Soft line break inside a paragraph.
    if (ch === "\n") {
      flush();
      out.push(<br key={key(ctx, "br")} />);
      i++;
      continue;
    }

    // The inline regexes are sticky (`y`) and module-shared, so their `lastIndex`
    // is clobbered by the recursive renderInline below. Capture the match end into
    // a local BEFORE recursing and advance `i` by that — never re-read `.lastIndex`
    // after recursion, or the outer scan rewinds and loops forever.

    // Link: [text](url) with a scheme-checked href.
    LINK_RE.lastIndex = i;
    const link = LINK_RE.exec(text);
    if (link && link.index === i) {
      const end = LINK_RE.lastIndex;
      const href = sanitizeUrl(link[2].replace(/^<|>$/g, ""));
      flush();
      if (href) {
        out.push(
          <a key={key(ctx, "a")} className="md-link lnk" href={href} target="_blank" rel="noopener noreferrer">
            {renderInline(link[1], ctx)}
          </a>,
        );
      } else {
        out.push(<Fragment key={key(ctx, "lt")}>{renderInline(link[1], ctx)}</Fragment>);
      }
      i = end;
      continue;
    }

    let matched = false;
    for (const rule of RULES) {
      rule.re.lastIndex = i;
      const m = rule.re.exec(text);
      if (m && m.index === i) {
        const end = rule.re.lastIndex;
        flush();
        out.push(rule.wrap(rule.raw ? m[1] : renderInline(m[1], ctx), ctx));
        i = end;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // Underscore emphasis only at word boundaries, so `snake_case` is left alone.
    if (ch === "_" && !WORD.test(text[i - 1] ?? "")) {
      UNDERSCORE_EM.lastIndex = i;
      const m = UNDERSCORE_EM.exec(text);
      const end = UNDERSCORE_EM.lastIndex;
      if (m && m.index === i && !WORD.test(text[end] ?? "")) {
        flush();
        out.push(<em key={key(ctx, "e")}>{renderInline(m[1], ctx)}</em>);
        i = end;
        continue;
      }
    }

    pending += ch;
    i++;
  }
  flush();
  return out;
}

/** Allow only safe link schemes; block `javascript:` and friends. Relative,
 *  anchor, http(s) and mailto links pass; anything else renders as plain text. */
function sanitizeUrl(url: string): string | null {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (/^[#/]/.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null; // some other scheme — drop it
  return trimmed; // bare path / fragment
}
