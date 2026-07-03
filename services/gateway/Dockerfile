# syntax=docker/dockerfile:1
FROM python:3.14-slim AS runtime

# uv binary from the official image. Must be >= the uv that wrote uv.lock (0.11).
# Re-confirm tag at build (CLAUDE.md rule 5).
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /uvx /bin/

ENV PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

# Dependency layer first for caching. Use the lock if committed; otherwise resolve.
COPY pyproject.toml uv.lock* ./
RUN uv sync --no-dev --frozen 2>/dev/null || uv sync --no-dev

COPY app ./app
# Schema is owned by Alembic; the app runs `alembic upgrade head` on startup
# (app/db.py:run_migrations). Ship the migration assets alongside the code.
COPY alembic.ini ./alembic.ini
COPY migrations ./migrations

EXPOSE 8080
# Compose override swaps this for --reload in dev.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]
