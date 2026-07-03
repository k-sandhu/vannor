"""Pure SAR/STR narrative-draft assembly (issue #296).

The narrative is the most-audited artefact in a compliance filing. This module
assembles a *first draft* from the structured case evidence so the analyst does
not start from a blank page — but it is a **starting point, not the final
report**: the analyst edits it before any decision. Keeping the assembly pure
(no DB, no I/O) makes it deterministic and unit-testable; the repository feeds it
the already-loaded case + context.

Inputs are plain dicts/values pulled off the ORM in the repository layer, so this
module has no SQLAlchemy import and can be exercised with literals in tests.
"""

from __future__ import annotations

from dataclasses import dataclass, field

# Human-readable phrases for the FtM topic codes that explain *why* a subject was
# flagged. Mirrors the customer_repo / UI topic vocabulary so the draft reads in
# plain compliance language, not raw codes.
_TOPIC_PHRASES: dict[str, str] = {
    "sanction": "appears on a sanctions list",
    "role.pep": "is a politically exposed person (PEP)",
    "pep": "is a politically exposed person (PEP)",
    "crime": "is linked to criminal activity",
    "crime.fraud": "is linked to fraud",
    "crime.fin": "is linked to financial crime",
    "crime.terror": "is linked to terrorism",
    "wanted": "is the subject of a wanted notice",
    "debarment": "is debarred",
}


def _topic_phrases(topics: list[str]) -> list[str]:
    """Map flag topics to short, de-duplicated plain-language phrases."""
    phrases: list[str] = []
    for raw in topics or []:
        phrase = _TOPIC_PHRASES.get(raw)
        if phrase is None and "pep" in raw:
            phrase = "is a politically exposed person (PEP)"
        if phrase and phrase not in phrases:
            phrases.append(phrase)
    return phrases


@dataclass
class SarNarrativeContext:
    """Everything the draft needs, gathered by the repository (no DB here).

    Every field is optional so the function degrades gracefully when a case has
    little context — a SAR can be drafted from the case alone.
    """

    case_ref: str
    subject_name: str
    entity_caption: str | None = None
    entity_schema: str | None = None
    score: float = 0.0
    risk: str | None = None
    topics: list[str] = field(default_factory=list)
    datasets: list[str] = field(default_factory=list)
    # Source-alert context.
    alert_typology: str | None = None
    alert_severity: str | None = None
    # Linked transaction external references.
    transaction_refs: list[str] = field(default_factory=list)
    # Customer context.
    customer_ref: str | None = None
    customer_risk: str | None = None
    customer_nationality: str | None = None
    customer_occupation: str | None = None


def build_narrative(ctx: SarNarrativeContext) -> str:
    """Assemble a first-draft SAR/STR narrative from the case evidence.

    Returns a multi-paragraph string. Deterministic and side-effect-free. The
    analyst edits this; it is a scaffold, not the filed report.
    """
    lines: list[str] = []

    # 1. Subject + filing trigger.
    subject = ctx.subject_name or "the subject"
    opener = (
        f"This report concerns {subject}"
        + (f" ({ctx.entity_schema})" if ctx.entity_schema else "")
        + f", the subject of case {ctx.case_ref}, which has been confirmed as "
        "suspicious following investigation."
    )
    lines.append(opener)

    # 2. Customer context (who they are to the bank).
    if ctx.customer_ref:
        bits = [f"The subject is bank customer {ctx.customer_ref}"]
        if ctx.customer_nationality:
            bits.append(f"nationality {ctx.customer_nationality}")
        if ctx.customer_occupation:
            bits.append(f"occupation {ctx.customer_occupation}")
        if ctx.customer_risk:
            bits.append(f"carrying a {ctx.customer_risk} customer risk rating")
        lines.append(", ".join(bits) + ".")

    # 3. Why flagged — the screening / typology basis.
    phrases = _topic_phrases(ctx.topics)
    if ctx.entity_caption and ctx.entity_caption != ctx.subject_name:
        match_sentence = (
            f"Screening matched the subject against {ctx.entity_caption}"
            f" with a similarity score of {round(ctx.score * 100)}%."
        )
        lines.append(match_sentence)
    if phrases:
        lines.append(
            "The matched record indicates the subject " + _join(phrases) + "."
        )
    if ctx.datasets:
        lines.append("Source lists: " + ", ".join(ctx.datasets) + ".")

    # 4. Source alert (what generated the case).
    if ctx.alert_typology:
        sev = f" ({ctx.alert_severity} severity)" if ctx.alert_severity else ""
        lines.append(
            f"The case originated from a {ctx.alert_typology} alert{sev}."
        )

    # 5. Linked transactions.
    if ctx.transaction_refs:
        refs = ", ".join(ctx.transaction_refs)
        lines.append(
            f"The following transaction(s) are linked to the suspicion: {refs}."
        )

    # 6. Analyst prompt — make explicit that this is a draft to complete.
    lines.append(
        "Investigator: describe the suspicious pattern, the activity observed, "
        "amounts and dates, and the basis for suspicion before filing."
    )

    return "\n\n".join(lines)


def _join(items: list[str]) -> str:
    """Oxford-comma join: ['a'] -> 'a'; ['a','b'] -> 'a and b'; more -> 'a, b, and c'."""
    if not items:
        return ""
    if len(items) == 1:
        return items[0]
    if len(items) == 2:
        return f"{items[0]} and {items[1]}"
    return ", ".join(items[:-1]) + f", and {items[-1]}"
