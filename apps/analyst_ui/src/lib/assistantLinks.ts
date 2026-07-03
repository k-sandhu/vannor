/** Linkify record references the assistant cites in prose (issue #195).
 *
 *  The chip-level deep-links live in AssistantPanel (a ToolLink per tool chip).
 *  This pure helper turns a record's *ref or label* (e.g. "CASE-1" or a subject
 *  name) into a clickable span wherever the model repeats it in its answer — but
 *  ONLY for tokens that belong to a record the assistant actually looked up, so a
 *  ref the model merely typed (never resolved) stays plain text. Generic over the
 *  link type so it stays decoupled from the panel and unit-testable. */

/** A run of plain text, or a record reference the user can click to navigate. */
export type RefSegment<L> = string | { ref: string; link: L };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Split `text` into plain strings and `{ref, link}` segments. A token (the
 *  record's structured ref like "CASE-1", or its display name) only becomes a
 *  segment when it stands alone (so "CASE-1" is not matched inside "CASE-12");
 *  1–2 char tokens are ignored to avoid spurious matches. */
export function linkifyRefs<L extends { label: string | null; ref?: string | null }>(
  text: string,
  links: readonly L[],
): RefSegment<L>[] {
  const map = new Map<string, L>();
  for (const link of links) {
    // Match either the ref the model is instructed to cite (e.g. CASE-1) or the
    // record's name, so a listed record is clickable however the answer names it.
    for (const token of [link.ref, link.label]) {
      if (token && token.length >= 3) map.set(token, link);
    }
  }
  if (!text || map.size === 0) return text ? [text] : [];

  // Longest tokens first so an exact longer ref wins at a shared position; the
  // lookarounds keep a token from matching inside a bigger alphanumeric token.
  const labels = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const re = new RegExp(`(?<![A-Za-z0-9-])(${labels.join("|")})(?![A-Za-z0-9-])`, "g");

  const out: RefSegment<L>[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ ref: m[0], link: map.get(m[0])! });
    last = m.index + m[0].length;
    if (re.lastIndex === m.index) re.lastIndex++; // guard against a zero-width match
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
