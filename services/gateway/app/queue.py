"""Async job-queue seam for transaction ingest (ADR 0007).

The transaction monitor runs **inline** in the pilot — ingest stores the batch
and evaluates the typology rules synchronously, mirroring the gateway's existing
best-effort side-effect pattern (screening history on ``/screen``). This module is
the single chokepoint that a production deployment swaps for an **ARQ + Redis**
worker without touching the routes:

* today, :func:`submit_ingest` calls :func:`transaction_repo.ingest_batch` in
  process and returns the result;
* tomorrow, it enqueues the batch onto Redis (``settings.redis_url``) and an ARQ
  worker runs the *same* ``ingest_batch`` function on a session of its own.

Keeping the route → queue → repo path stable means the swap is config + a worker
container (a documented fast-follow), not an API change.
"""

from __future__ import annotations

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from . import transaction_repo
from .schemas import IngestResult, TransactionIn

# When an ARQ worker is wired this flips to False and submit_ingest enqueues.
RUN_INLINE = True


async def submit_ingest(
    session: AsyncSession,
    txns: list[TransactionIn],
    actor: str,
    http: httpx.AsyncClient | None = None,
) -> IngestResult:
    """Process a transaction batch (inline today; ARQ-enqueued in production).

    ``http`` is the yente client for counterparty interdiction screening (issue
    #295); the route passes ``app.state.http``. When the work moves onto an ARQ
    worker the worker will build its own client, so this stays the single seam.
    """
    return await transaction_repo.ingest_batch(session, txns, actor, http)
