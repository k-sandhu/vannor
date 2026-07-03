"""ObjectStorage down-endpoint behavior (issue #360).

A constructed-but-unreachable MinIO (live-but-down endpoint) must surface as
``StorageUnavailable`` (routes → 503), not let a raw S3Error/urllib3 error escape
as a 500 — and the health probe must do a REAL reachability check, not just
confirm the client object was constructed (which does no network I/O).
"""

import sys
import types

import pytest

from app.storage import ObjectStorage, StorageUnavailable


class _UpClient:
    def bucket_exists(self, bucket):
        return True

    def make_bucket(self, bucket):
        return None

    def put_object(self, bucket, key, stream, length, content_type):
        return None

    def get_object(self, bucket, key):
        class _R:
            def read(self):
                return b"ok"

            def close(self):
                pass

            def release_conn(self):
                pass

        return _R()


class _DownClient:
    """Constructs fine, but every network op raises — like a live-but-unreachable
    MinIO (S3Error / urllib3 MaxRetryError in the real SDK)."""

    def bucket_exists(self, bucket):
        raise RuntimeError("MaxRetryError: connection refused")

    def make_bucket(self, bucket):
        raise RuntimeError("MaxRetryError: connection refused")

    def put_object(self, *a, **kw):
        raise RuntimeError("MaxRetryError: connection refused")

    def get_object(self, *a, **kw):
        raise RuntimeError("MaxRetryError: connection refused")


def _install(monkeypatch, client_factory):
    mod = types.ModuleType("minio")
    mod.Minio = lambda *a, **kw: client_factory()
    monkeypatch.setitem(sys.modules, "minio", mod)


def test_put_get_on_unreachable_endpoint_raise_storage_unavailable(monkeypatch):
    _install(monkeypatch, _DownClient)
    s = ObjectStorage()
    with pytest.raises(StorageUnavailable):
        s.put_bytes("imports", "k", b"x")
    with pytest.raises(StorageUnavailable):
        s.get_bytes("imports", "k")


def test_reachable_is_false_when_endpoint_down(monkeypatch):
    _install(monkeypatch, _DownClient)
    assert ObjectStorage().reachable() is False


def test_reachable_is_true_when_endpoint_up(monkeypatch):
    _install(monkeypatch, _UpClient)
    assert ObjectStorage().reachable() is True


def test_reachable_is_false_when_sdk_missing(monkeypatch):
    monkeypatch.setitem(sys.modules, "minio", None)  # `import minio` → ImportError
    assert ObjectStorage().reachable() is False


def test_up_endpoint_still_round_trips(monkeypatch):
    _install(monkeypatch, _UpClient)
    s = ObjectStorage()
    assert s.put_bytes("imports", "k", b"data") == "imports/k"
    assert s.get_bytes("imports", "k") == b"ok"
