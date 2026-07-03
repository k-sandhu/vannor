"""Pure validation for uploaded client/KYC documents (no DB, no I/O).

Mirrors ``watchlist_csv`` as a small, dependency-free validation module. The
declared ``Content-Type`` from the browser is client-supplied and spoofable, so
the trustworthy signal is a magic-byte sniff of the first bytes. We accept only
PDF / JPEG / PNG, persist the *sniffed* type (never the raw client value), and
reject a declared type that contradicts the content (the rename-and-upload hole).

Virus / malware scanning is intentionally out of scope for the pilot — a real
deployment would route uploads through an AV/sandbox before persisting (ADR 0014).
"""

from __future__ import annotations

ALLOWED_MIME: frozenset[str] = frozenset(
    {"application/pdf", "image/jpeg", "image/png"}
)
ALLOWED_DOC_TYPES: frozenset[str] = frozenset(
    {"passport", "id", "proof_of_address", "other"}
)


class DocumentValidationError(ValueError):
    """Base for upload validation failures."""


class DocumentTypeNotAllowed(DocumentValidationError):
    """The file content isn't an allowed type, or contradicts the declared one
    (endpoint → 415)."""


class DocTypeInvalid(DocumentValidationError):
    """The ``doc_type`` form field isn't one of the allowed categories
    (endpoint → 422)."""


def sniff_content_type(data: bytes) -> str | None:
    """Return the MIME type implied by the leading magic bytes, or None.

    Cheap and dependency-free — covers exactly the three formats we accept.
    """
    if data.startswith(b"%PDF"):
        return "application/pdf"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    return None


def validate_upload(
    data: bytes, declared_content_type: str | None, doc_type: str
) -> str:
    """Validate a document upload; return the validated (sniffed) content type.

    Raises ``DocTypeInvalid`` (422) for a bad category and
    ``DocumentTypeNotAllowed`` (415) when the bytes aren't an allowed format or
    the declared type contradicts the sniffed one. The size cap (413) is checked
    in the route before this is called.
    """
    if doc_type not in ALLOWED_DOC_TYPES:
        raise DocTypeInvalid(
            f"doc_type must be one of {sorted(ALLOWED_DOC_TYPES)}"
        )
    sniffed = sniff_content_type(data)
    if sniffed is None or sniffed not in ALLOWED_MIME:
        raise DocumentTypeNotAllowed(
            "unsupported file type — allowed: PDF, JPEG, PNG"
        )
    declared = (declared_content_type or "").split(";", 1)[0].strip().lower()
    if declared in ALLOWED_MIME and declared != sniffed:
        # Declared an allowed type, but the bytes are a different allowed type —
        # treat the mismatch as a spoof and reject.
        raise DocumentTypeNotAllowed(
            f"declared content-type {declared!r} does not match file content"
        )
    return sniffed
