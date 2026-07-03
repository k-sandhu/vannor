/** Downloadable header + example row for the watchlist bulk-import format.
 *  Must match the gateway's accepted columns (see app/watchlist_csv.py). */
export const CSV_TEMPLATE =
  "name,schema,birthDate,nationality,idNumber,passportNumber,registrationNumber,address,aliases,topics,notes\n" +
  "Jane Doe,Person,1980-01-01,us,19800101123,A1234567,,12 Market St; Metro City,Jane D;J Doe,sanction,Example entry\n";

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

/** Quote a CSV field when it contains a delimiter, quote or newline. */
function csvField(value: unknown): string {
  // A real number is never a formula-injection vector, and quote-prefixing it
  // (`'-123`) turns amounts into text in Excel — pass it through verbatim so
  // negative amounts stay numeric in exported evidence (issue #361).
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  let s = value == null ? "" : String(value);
  const formulaSafe = FORMULA_TRIGGER_RE.test(s);
  if (formulaSafe) s = `'${s}`;
  if (formulaSafe || /[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Render rows (array of objects) to a CSV string given an ordered column list. */
export function toCSV<T extends Record<string, unknown>>(
  rows: T[],
  columns: { key: keyof T; header: string }[],
): string {
  const head = columns.map((c) => csvField(c.header)).join(",");
  const body = rows.map((r) => columns.map((c) => csvField(r[c.key])).join(",")).join("\n");
  return `${head}\n${body}`;
}

/** Trigger a client-side file download for the given text content.
 *
 *  The UTF-8 BOM prefix is load-bearing: Excel (the analyst default) sniffs a
 *  BOM-less CSV as the legacy ANSI codepage, so Arabic subject names — core
 *  data in this platform's bilingual deployments — render as mojibake without
 *  it (issue #361). */
export function download(filename: string, content: string, mime = "text/csv;charset=utf-8"): void {
  const blob = new Blob(["\uFEFF", content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Machine codes for batch pre-run problems; pages translate them
 *  (`batchProblem_<code>` i18n keys). Any problem makes the row non-runnable. */
export type SubjectProblem = "missingName" | "badDob" | "badNationality" | "overLimit";

export interface SubjectPreviewRow {
  /** 1-based line number in the pasted/uploaded text (blank lines counted). */
  line: number;
  name: string;
  birth_date?: string;
  nationality?: string;
  problems: SubjectProblem[];
}

/** Year, year-month or full ISO date — what the gateway accepts for birth_date. */
const DOB_RE = /^\d{4}(-\d{2}(-\d{2})?)?$/;
/** Nationality as a 2–3 letter code (ISO alpha-2/alpha-3). */
const NATIONALITY_RE = /^[A-Za-z]{2,3}$/;

/** Validate a subject list for the batch pre-run preview. Same line discipline
 *  as parseSubjectList (blank lines + a leading header skipped) plus per-row
 *  checks; clean rows beyond `max` are flagged instead of silently dropped.
 *  Problem rows do not consume the runnable cap. */
export function validateSubjectList(text: string, max: number): SubjectPreviewRow[] {
  const out: SubjectPreviewRow[] = [];
  const lines = text.split(/\r?\n/);
  let runnable = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/[,\t]/).map((c) => c.trim());
    const name = cols[0];
    if (out.length === 0 && /^(name|full ?name|subject)$/i.test(name)) continue;
    const problems: SubjectProblem[] = [];
    if (!name) problems.push("missingName");
    if (cols[1] && !DOB_RE.test(cols[1])) problems.push("badDob");
    if (cols[2] && !NATIONALITY_RE.test(cols[2])) problems.push("badNationality");
    if (problems.length === 0 && runnable >= max) problems.push("overLimit");
    if (problems.length === 0) runnable++;
    out.push({
      line: i + 1,
      name,
      birth_date: cols[1] || undefined,
      nationality: cols[2] || undefined,
      problems,
    });
  }
  return out;
}

/** Parse a pasted/uploaded list of subjects: one per line, optional
 *  `name, dob, nationality` columns. Blank lines and a leading header are skipped. */
export function parseSubjectList(text: string): {
  name: string;
  birth_date?: string;
  nationality?: string;
}[] {
  const out: { name: string; birth_date?: string; nationality?: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/[,\t]/).map((c) => c.trim());
    const name = cols[0];
    if (!name) continue;
    // Skip an obvious header row.
    if (out.length === 0 && /^(name|full ?name|subject)$/i.test(name)) continue;
    out.push({
      name,
      birth_date: cols[1] || undefined,
      nationality: cols[2] || undefined,
    });
  }
  return out;
}
