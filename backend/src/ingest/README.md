# Ingest compatibility routes

`src/main.py` mounts [this router](router.py) at `/api/v1/ingest` for existing
clients. The router reuses the [upload handlers](../platform/upload/handlers.py)
and [legacy import routes](../platform/imports/legacy_router.py). It does not
own a separate worker or queue.

- [IngestService](service.py) looks up, batches and cancels tasks by source
  type. [Normalizers](shared/task/normalizers.py) adapt results to the
  [compatibility schemas](schemas.py).
- [Upload](../platform/upload/) owns local file jobs and the ETL worker.
  [File processing](../infra/file_processing/) supplies OCR, MineRU and rules.
- [Imports](../platform/imports/) owns one-time external snapshots.
  [Synchronize](../platform/synchronize/) owns durable bindings and runs.

Change the owning service, not a second implementation here. When changing the
compatibility surface, check [upload tests](../../tests/ingest/),
[ETL tests](../../tests/etl/README.md) and the
[public contract](../../tests/architecture/test_entrypoint_public_contract.py).
