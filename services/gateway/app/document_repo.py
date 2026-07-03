"""Data-access for client/KYC document attachments (ADR 0014).

Shared orchestration for both attach points (customer + case): store the bytes
in MinIO (bucket ``client-documents``), index the metadata in the ``documents``
table, and append one immutable audit event (``CustomerEvent``/``CaseEvent`` of
``type="document"``) — all in one transaction. Append-only: there is no update
or delete path. Pure mime/size validation lives in ``document_validation``.
"""

from __future__ import annotations

import hashlib
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from .config import settings
from .models import CaseEvent, CustomerEvent, Document, new_id, now_ms
from .schemas import DocumentOut
from .storage import ObjectStorage

# Owner discriminators understood by this module.
OWNER_CUSTOMER = "customer"
OWNER_CASE = "case"


def to_document_out(d: Document) -> DocumentOut:
    """Project a row to the API model. Never exposes ``object_key`` (internal
    storage layout)."""
    return DocumentOut(
        id=d.id,
        owner_type=d.owner_type,
        owner_id=d.owner_id,
        doc_type=d.doc_type,
        filename=d.filename,
        content_type=d.content_type,
        size_bytes=d.size_bytes,
        uploaded_by=d.uploaded_by,
        uploaded_ts=d.ts,
        sha256=d.sha256,
        review_status=d.review_status,
        reviewed_by=d.reviewed_by,
        reviewed_ts=d.reviewed_ts,
        expiry_date=d.expiry_date,
        rejection_reason=d.rejection_reason,
    )


def safe_filename(name: str) -> str:
    """Strip path separators, control chars and the double-quote (which would
    break a quoted header value), and cap length — so the value is safe in an
    object key and as a display name. The download header itself is built by
    ``content_disposition_inline`` (RFC 6266) for full correctness."""
    base = (name or "").replace("\\", "/").split("/")[-1]
    base = "".join(ch for ch in base if ch.isprintable() and ch not in '\r\n"')
    base = base.strip() or "upload"
    return base[:200]


def content_disposition_inline(filename: str) -> str:
    """Build a safe ``Content-Disposition: inline`` header value (RFC 6266).

    Emits an ASCII ``filename=`` fallback (control / quote / semicolon /
    non-ASCII stripped, so the quoted-string can't be broken out of and the
    header stays latin-1-encodable — a raw non-ASCII name would otherwise 500)
    plus a percent-encoded ``filename*=UTF-8''…`` so non-ASCII names (e.g.
    Arabic) survive intact for the download.
    """
    name = safe_filename(filename)
    ascii_fallback = "".join(c for c in name if 32 <= ord(c) < 127 and c not in '"\\;')
    ascii_fallback = ascii_fallback.strip() or "document"
    return f"inline; filename=\"{ascii_fallback}\"; filename*=UTF-8''{quote(name, safe='')}"


def _document_event(owner_type: str, owner_id: str, actor: str, text: str, ts: int):
    """Build an append-only ``type="document"`` audit event on the owner."""
    text = text[:2000]
    if owner_type == OWNER_CUSTOMER:
        return CustomerEvent(
            customer_id=owner_id, ts=ts, actor=actor, type="document", text=text
        )
    return CaseEvent(case_id=owner_id, ts=ts, actor=actor, type="document", text=text)


def _audit_event(owner_type: str, owner_id: str, actor: str, doc_type: str, filename: str):
    return _document_event(
        owner_type, owner_id, actor, f"{doc_type}:{filename}", now_ms()
    )


async def add_document(
    session: AsyncSession,
    storage: ObjectStorage,
    *,
    owner_type: str,
    owner_id: str,
    data: bytes,
    filename: str,
    content_type: str,
    doc_type: str,
    actor: str,
) -> Document:
    """Persist a validated document: bytes → MinIO, row → DB, audit event → owner.

    Raises ``StorageUnavailable`` if the bytes can't be stored (endpoint → 503).
    The MinIO SDK is blocking, so the put runs off the event loop.
    """
    doc_id = new_id()
    key = f"{owner_type}/{owner_id}/{doc_id}/{safe_filename(filename)}"
    object_key = await run_in_threadpool(
        storage.put_bytes, settings.minio_bucket_documents, key, data, content_type
    )
    doc = Document(
        id=doc_id,
        owner_type=owner_type,
        owner_id=owner_id,
        ts=now_ms(),
        uploaded_by=actor,
        doc_type=doc_type,
        filename=filename,
        content_type=content_type,
        size_bytes=len(data),
        object_key=object_key,
        sha256=hashlib.sha256(data).hexdigest(),
    )
    session.add(doc)
    session.add(_audit_event(owner_type, owner_id, actor, doc_type, filename))
    await session.commit()
    await session.refresh(doc)
    return doc


async def list_documents(
    session: AsyncSession, owner_type: str, owner_id: str
) -> list[Document]:
    stmt = (
        select(Document)
        .where(Document.owner_type == owner_type, Document.owner_id == owner_id)
        .order_by(Document.ts.desc())
    )
    return list((await session.scalars(stmt)).all())


async def get_document(
    session: AsyncSession, owner_type: str, owner_id: str, doc_id: str
) -> Document | None:
    """Fetch one document, guarding tenancy: the path owner must match the row's
    owner (a guessed ``doc_id`` for another customer/case returns None → 404)."""
    stmt = select(Document).where(
        Document.id == doc_id,
        Document.owner_type == owner_type,
        Document.owner_id == owner_id,
    )
    return await session.scalar(stmt)


async def set_review(
    session: AsyncSession,
    owner_type: str,
    owner_id: str,
    doc_id: str,
    *,
    status: str,
    actor: str,
    expiry: str | None = None,
    reason: str | None = None,
) -> DocumentOut | None:
    """Record an analyst's review decision on a document (issue #238).

    Updates ``review_status`` + ``reviewed_by/ts`` (and ``expiry_date`` /
    ``rejection_reason`` when supplied), and appends an immutable
    ``type="document"`` audit event on the owner so the trail records who reviewed
    what, when (Module H invariant). Tenancy-guarded like the download path: a
    ``doc_id`` that doesn't belong to the path owner returns ``None`` → 404.

    A non-``rejected`` decision clears any stale ``rejection_reason``. ``expiry``
    is only written when provided (``None`` leaves the prior value); the route
    validates the ISO date.
    """
    doc = await get_document(session, owner_type, owner_id, doc_id)
    if doc is None:
        return None

    now = now_ms()
    doc.review_status = status
    doc.reviewed_by = actor
    doc.reviewed_ts = now
    if expiry is not None:
        doc.expiry_date = expiry
    doc.rejection_reason = reason if status == "rejected" else None

    parts = [f"review {status}"]
    if status == "rejected" and reason:
        parts.append(f"reason: {reason}")
    if doc.expiry_date:
        parts.append(f"expires {doc.expiry_date}")
    text = f"{doc.doc_type}:{doc.filename} — {'; '.join(parts)}"
    session.add(_document_event(owner_type, owner_id, actor, text, now))
    await session.commit()
    await session.refresh(doc)
    return to_document_out(doc)


async def read_bytes(storage: ObjectStorage, doc: Document) -> bytes:
    """Read a document's bytes from object storage (off the event loop).

    ``object_key`` is the canonical ``bucket/key``; split it back for the SDK.
    Raises ``StorageUnavailable`` if storage is down (endpoint → 503).
    """
    bucket, _, key = doc.object_key.partition("/")
    return await run_in_threadpool(storage.get_bytes, bucket, key)
