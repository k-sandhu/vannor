"""Object storage (MinIO / S3) for watchlist bulk-upload provenance.

Holds the raw uploaded CSV for every bulk import and (future M2) published FtM
snapshots. The MinIO client is created lazily and the whole layer degrades
gracefully: if the SDK isn't installed or the endpoint is unreachable,
``available`` is False and bulk import is rejected with a clear error — the rest
of the gateway (single-entry CRUD, screening, cases) is unaffected.

Tests override the ``get_storage`` FastAPI dependency with an in-memory double,
so the suite never needs a live MinIO.
"""

from __future__ import annotations

import io
import logging

from .config import settings

log = logging.getLogger("gateway.storage")


class ObjectStorage:
    """Thin wrapper over the MinIO client with a lazy connection."""

    def __init__(self) -> None:
        self._client = None
        self._init_error: str | None = None

    # -- connection -----------------------------------------------------------

    def _connect(self):
        if self._client is not None:
            return self._client
        try:
            from minio import Minio  # imported lazily so the app loads without it
        except Exception as e:  # noqa: BLE001
            self._init_error = f"minio SDK unavailable: {e}"
            log.warning(self._init_error)
            return None
        try:
            self._client = Minio(
                settings.minio_endpoint,
                access_key=settings.minio_access_key,
                secret_key=settings.minio_secret_key,
                secure=settings.minio_secure,
            )
        except Exception as e:  # noqa: BLE001
            self._init_error = f"minio client init failed: {e}"
            log.warning(self._init_error)
            return None
        return self._client

    @property
    def available(self) -> bool:
        """The client could be constructed (SDK present + config parsed). NOTE:
        this does **no** network I/O — a constructed client says nothing about
        whether the endpoint is reachable. Use :meth:`reachable` for a real probe."""
        return self._connect() is not None

    def reachable(self) -> bool:
        """A real reachability probe: does one lightweight network call
        (``bucket_exists``) against the endpoint. False when the SDK is missing,
        the client can't be built, or the server is down/unreachable (issue #360).
        Never raises — a failed probe is the signal for the health board."""
        client = self._connect()
        if client is None:
            return False
        try:
            client.bucket_exists(settings.minio_bucket_imports)
            return True
        except Exception:  # noqa: BLE001 — any transport/S3 error means "not reachable"
            return False

    def ensure_buckets(self) -> None:
        """Create the storage buckets if missing (best-effort, never raises)."""
        client = self._connect()
        if client is None:
            return
        for bucket in (
            settings.minio_bucket_imports,
            settings.minio_bucket_published,
            settings.minio_bucket_documents,
        ):
            try:
                if not client.bucket_exists(bucket):
                    client.make_bucket(bucket)
            except Exception:  # noqa: BLE001
                log.exception("could not ensure bucket %s", bucket)

    # -- objects --------------------------------------------------------------

    def put_bytes(
        self, bucket: str, key: str, data: bytes, content_type: str = "application/octet-stream"
    ) -> str:
        """Store ``data`` at ``bucket/key``; returns the canonical ``bucket/key``.

        Raises ``StorageUnavailable`` if storage is not usable — callers that
        require provenance (bulk import) surface this as a 503.
        """
        client = self._connect()
        if client is None:
            raise StorageUnavailable(self._init_error or "object storage unavailable")
        try:
            client.put_object(
                bucket, key, io.BytesIO(data), length=len(data), content_type=content_type
            )
        except Exception as e:  # noqa: BLE001 — a constructed-but-down endpoint
            # A live-but-unreachable MinIO raises S3Error/urllib3 errors here; map
            # them to StorageUnavailable so callers answer 503, not a raw 500
            # (issue #360). Only client==None was handled before.
            raise StorageUnavailable(f"object storage write failed: {type(e).__name__}") from e
        return f"{bucket}/{key}"

    def get_bytes(self, bucket: str, key: str) -> bytes:
        client = self._connect()
        if client is None:
            raise StorageUnavailable(self._init_error or "object storage unavailable")
        try:
            resp = client.get_object(bucket, key)
        except Exception as e:  # noqa: BLE001 — see put_bytes (issue #360)
            raise StorageUnavailable(f"object storage read failed: {type(e).__name__}") from e
        try:
            return resp.read()
        finally:
            resp.close()
            resp.release_conn()


class StorageUnavailable(RuntimeError):
    """Raised when an operation needs object storage but it isn't usable."""


# Process-wide singleton, swapped out in tests via the dependency override.
_storage = ObjectStorage()


def get_storage() -> ObjectStorage:
    """FastAPI dependency returning the shared object-storage client."""
    return _storage
