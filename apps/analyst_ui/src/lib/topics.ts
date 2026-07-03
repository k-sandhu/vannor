/** FollowTheMoney topic codes → analyst-readable meaning. The codes that
 *  arrive on hits/cases ("role.pep", "sanction.linked", …) say WHY a subject
 *  is risky, but only if you already know the vocabulary — these helpers turn
 *  them into labelled, severity-toned chips. Unknown codes fall back to a
 *  humanized form, never raw. */
import { humanizeKey } from "./format";

export type TopicTone = "red" | "amber" | "gray";

/** Severity colouring: red = prohibitive (sanctions/crime), amber = elevated
 *  diligence (PEP and associates), gray = informational. */
const TOPIC_TONE: Record<string, TopicTone> = {
  sanction: "red",
  "sanction.linked": "red",
  "sanction.counter": "red",
  crime: "red",
  "crime.fin": "red",
  "crime.fraud": "red",
  "crime.terror": "red",
  wanted: "red",
  debarment: "red",
  "export.control": "red",
  "role.pep": "amber",
  "role.rca": "amber",
  "role.pol": "amber",
  "corp.disqual": "amber",
  poi: "amber",
};

/** i18n key for a topic code ("role.pep" → "topic_role_pep"). */
export function topicLabelKey(code: string): string {
  return `topic_${code.replace(/\./g, "_")}`;
}

export function topicTone(code: string): TopicTone {
  return TOPIC_TONE[code] ?? "gray";
}

/** Fallback label when the code has no translation ("export.control" →
 *  "Export Control" — humanizeKey alone doesn't split on dots). */
export function topicFallback(code: string): string {
  return humanizeKey(code.replace(/\./g, " "));
}

/** Order topics worst-first so a capped chip row leads with what matters. */
export function sortTopicsBySeverity(codes: string[]): string[] {
  const rank: Record<TopicTone, number> = { red: 2, amber: 1, gray: 0 };
  return [...codes].sort((a, b) => rank[topicTone(b)] - rank[topicTone(a)]);
}
