// Parse docs/FEATURE_CHECKLIST.md into a structured view for the Features page.
// Pure + dependency-free so the page derives entirely from the doc (single
// source of truth — it can never drift from FEATURE_CHECKLIST.md). The doc body
// arrives from the build-time docs bundle (lib/docs.ts → docs.generated.ts).

export type FeatureStatus = "done" | "partial" | "planned";

export interface FeatureItem {
  status: FeatureStatus;
  /** Item text with Markdown preserved (rendered inline by the page). */
  text: string;
  /** Nearest preceding heading (## or ###), as plain text. */
  section: string;
}

export interface FeatureModule {
  /** Module name, e.g. `A. Integration Hub ("The Hub")`. */
  module: string;
  /** Raw status cell text, e.g. `🟡 Partial`. */
  status: string;
  statusKind: FeatureStatus | "mixed";
  summary: string;
}

export interface FeatureChecklist {
  modules: FeatureModule[];
  items: FeatureItem[];
  counts: Record<FeatureStatus, number> & { total: number };
  /** `Last reviewed:` date from the doc, if present. */
  reviewed?: string;
}

const ITEM_RE = /^\s*-\s*\[([ xX])\]\s*(.*)$/;
const HEADING_RE = /^(#{2,6})\s+(.+?)\s*#*\s*$/;
const STATUS_EMOJI = /[✅🟢🟡⬜🔴🟠]/u; // ✅🟢🟡⬜🔴🟠

/** Strip the Markdown a heading/cell might carry so labels render as plain text:
 *  links → their text, then emphasis/code markers removed. */
export function stripInlineMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // [text](url) → text
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyItem(content: string, checked: boolean): FeatureStatus {
  if (content.includes("✅")) return "done"; // ✅
  if (content.includes("🟡")) return "partial"; // 🟡
  if (content.includes("⬜")) return "planned"; // ⬜
  return checked ? "done" : "planned";
}

function classifyModule(statusCell: string): FeatureStatus | "mixed" {
  if (statusCell.includes("✅") || statusCell.includes("🟢")) return "done"; // ✅ / 🟢
  if (statusCell.includes("🟡")) return "partial"; // 🟡
  if (statusCell.includes("⬜") || statusCell.includes("🔴")) return "planned"; // ⬜ / 🔴
  return "mixed";
}

/** Split a `| a | b | c |` table row into trimmed cells (drops the empty edges). */
function splitRow(line: string): string[] {
  const cells = line.split("|").map((c) => c.trim());
  if (cells.length && cells[0] === "") cells.shift();
  if (cells.length && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

function isTableRow(line: string): boolean {
  return line.includes("|");
}

function isDelimiterRow(line: string): boolean {
  return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line) && line.includes("-");
}

/** Parse the "Status at a glance" table that follows its heading. */
function parseModules(lines: string[]): FeatureModule[] {
  const start = lines.findIndex((l) => HEADING_RE.test(l) && /status at a glance/i.test(l));
  if (start === -1) return [];
  const modules: FeatureModule[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (HEADING_RE.test(line)) break; // next section ends the table
    if (!isTableRow(line)) {
      if (modules.length) break; // table finished
      continue; // not into the table yet
    }
    if (isDelimiterRow(line)) continue;
    const cells = splitRow(line);
    if (cells.length < 3) continue;
    if (/^proposal module$/i.test(cells[0])) continue; // header row
    modules.push({
      module: stripInlineMarkdown(cells[0]),
      status: cells[1].trim(),
      statusKind: classifyModule(cells[1]),
      summary: stripInlineMarkdown(cells.slice(2).join(" ")),
    });
  }
  return modules;
}

/** Parse FEATURE_CHECKLIST.md (or any doc with the same `- [ ] emoji text`
 *  convention) into modules, classified checklist items and roll-up counts. */
export function parseFeatureChecklist(body: string): FeatureChecklist {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const reviewed = body.match(/Last reviewed:\s*(\d{4}-\d{2}-\d{2})/i)?.[1];

  const items: FeatureItem[] = [];
  let section = "General";
  for (const line of lines) {
    const heading = HEADING_RE.exec(line);
    if (heading) {
      section = stripInlineMarkdown(heading[2]);
      continue;
    }
    const item = ITEM_RE.exec(line);
    if (!item) continue;
    const checked = item[1].toLowerCase() === "x";
    const content = item[2];
    const status = classifyItem(content, checked);
    const text = content.replace(STATUS_EMOJI, "").replace(/^\s*…?\s*/, "").trim();
    items.push({ status, text, section });
  }

  const counts = { done: 0, partial: 0, planned: 0, total: items.length };
  for (const it of items) counts[it.status]++;

  return { modules: parseModules(lines), items, counts, reviewed };
}
