"""Unit tests for the real ObjectStorage adapter (issue #364).

Every other test swaps the storage singleton for MemoryStorage (conftest), so
the real adapter — lazy connect, degrade-to-unavailable, bucket bootstrap,
connection cleanup — had 0% coverage; an SDK upgrade or endpoint-config typo
misbehaved untested. These stub the ``minio`` module itself, no live MinIO.
"""

import sys
import types

import pytest

from app.storage import ObjectStorage, StorageUnavailable


class FakeMinioClient:
    def __init__(self, *a, **kw):
        self.put_calls: list[tuple] = []
        self.existing_buckets: set[str] = set()
        self.made_buckets: list[str] = []
        self.bucket_exists_raises = False

    def bucket_exists(self, bucket: str) -> bool:
        if self.bucket_exists_raises:
            raise RuntimeError("connection refused")
        return bucket in self.existing_buckets

    def make_bucket(self, bucket: str) -> None:
        self.made_buckets.append(bucket)

    def put_object(self, bucket, key, stream, length, content_type):
        self.put_calls.append((bucket, key, stream.read(), length, content_type))

    def get_object(self, bucket, key):
        class _Resp:
            def __init__(self) -> None:
                self.closed = False
                self.released = False

            def read(self) -> bytes:
                return b"stored-bytes"

            def close(self) -> None:
                self.closed = True

            def release_conn(self) -> None:
                self.released = True

        self.last_resp = _Resp()
        return self.last_resp


@pytest.fixture
def fake_minio(monkeypatch):
    """Install a stub `minio` module; returns the client instances it creates."""
    created: list[FakeMinioClient] = []

    def _factory(*a, **kw):
        c = FakeMinioClient(*a, **kw)
        created.append(c)
        return c

    mod = types.ModuleType("minio")
    mod.Minio = _factory
    monkeypatch.setitem(sys.modules, "minio", mod)
    return created


def test_unavailable_when_sdk_import_fails(monkeypatch):
    # sys.modules[name] = None makes `import minio` raise ImportError.
    monkeypatch.setitem(sys.modules, "minio", None)
    s = ObjectStorage()
    assert s.available is False
    with pytest.raises(StorageUnavailable):
        s.put_bytes("b", "k", b"x")
    with pytest.raises(StorageUnavailable):
        s.get_bytes("b", "k")


def test_unavailable_when_client_init_fails(monkeypatch):
    mod = types.ModuleType("minio")

    def _boom(*a, **kw):
        raise RuntimeError("bad endpoint")

    mod.Minio = _boom
    monkeypatch.setitem(sys.modules, "minio", mod)
    s = ObjectStorage()
    assert s.available is False
    with pytest.raises(StorageUnavailable) as exc:
        s.put_bytes("b", "k", b"x")
    assert "init failed" in str(exc.value)


def test_put_bytes_round_trip_and_canonical_key(fake_minio):
    s = ObjectStorage()
    ref = s.put_bytes("imports", "2026/file.csv", b"a,b,c", content_type="text/csv")
    assert ref == "imports/2026/file.csv"
    (client,) = fake_minio
    assert client.put_calls == [("imports", "2026/file.csv", b"a,b,c", 5, "text/csv")]


def test_get_bytes_releases_the_connection(fake_minio):
    s = ObjectStorage()
    data = s.get_bytes("imports", "k")
    assert data == b"stored-bytes"
    (client,) = fake_minio
    assert client.last_resp.closed is True
    assert client.last_resp.released is True


def test_ensure_buckets_never_raises_and_creates_missing(fake_minio):
    s = ObjectStorage()
    s.ensure_buckets()  # none exist → all created
    (client,) = fake_minio
    assert len(client.made_buckets) == 3

    # A failing bucket_exists is swallowed (best-effort bootstrap contract).
    client.bucket_exists_raises = True
    s.ensure_buckets()  # must not raise


def test_client_is_created_once_and_reused(fake_minio):
    s = ObjectStorage()
    assert s.available is True
    s.put_bytes("b", "k1", b"x")
    s.put_bytes("b", "k2", b"y")
    assert len(fake_minio) == 1  # lazy connect happened exactly once
