from __future__ import annotations

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Gateway configuration, populated from env (see .env.example)."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # yente screening API base URL (in-compose service name by default).
    yente_base_url: str = "http://yente:8000"
    # Dataset to screen against: `all` = OpenSanctions default + local blacklist.
    # This is the screening floor: `yente_client.screen()` always uses this value
    # and ignores any per-request `dataset` override, so a screen can never be
    # narrowed below `all` (issue #149 / G1; screening-completeness invariant #1).
    # There is NO silent per-request fallback — if the combined collection fails to
    # resolve, the screen surfaces as 502 (failing loud is correct, issue #11). An
    # operator may set YENTE_DATASET=default in .env as a deliberate, visible
    # config change only if their yente cannot resolve `all` (see docs/RUNBOOK.md).
    yente_dataset: str = "all"
    # Per-request timeout to yente (the first index can make early calls slow).
    request_timeout: float = 30.0
    gateway_log_level: str = "info"

    # --- observability (ADR 0010) ---------------------------------------------
    # Log output: `json` (structured, one object per line — what Loki ingests)
    # or `console` (human-friendly, for local `uv run` sessions).
    gateway_log_format: str = "json"
    # Static bearer token Prometheus presents to scrape /metrics. Empty ->
    # /metrics is disabled (404), mirroring the admin-secret pattern. The dev
    # value is set in compose; rotate it in production like any secret.
    metrics_token: str = ""

    # --- persistence (case management, history, analytics) --------------------
    # Async SQLAlchemy URL. Defaults to a local SQLite file so the gateway runs
    # standalone; compose points this at the operational Postgres
    # (postgresql+asyncpg://aml:...@postgres:5432/aml).
    database_url: str = "sqlite+aiosqlite:///./gateway.db"
    db_echo: bool = False

    # --- object storage (MinIO / S3) for watchlist bulk uploads ---------------
    # Raw uploaded CSVs and (future M2) published FtM snapshots live here. The
    # gateway talks to MinIO over the internal compose network. When the SDK is
    # unavailable or the endpoint is empty, storage is disabled and bulk import
    # is rejected with a clear error (single-entry CRUD still works).
    minio_endpoint: str = "minio:9000"
    minio_access_key: str = "aml"
    minio_secret_key: str = "aml_dev_pw"
    minio_secure: bool = False  # plain HTTP in dev
    minio_bucket_imports: str = "watchlist-imports"
    minio_bucket_published: str = "watchlist-published"
    # KYC / evidence documents attached to customers + cases (ADR 0014). Same
    # MinIO instance, separate bucket; streamed back through the gateway behind
    # the auth role floor (never presigned).
    minio_bucket_documents: str = "client-documents"

    # Max bulk-upload size (bytes) and row count — guards memory + abuse.
    watchlist_import_max_bytes: int = 5 * 1024 * 1024  # 5 MB
    watchlist_import_max_rows: int = 5000
    # Cap on entries snapshotted when publishing the managed list to yente (#291).
    watchlist_publish_max_entries: int = 100_000
    # Max size of a single uploaded client document (KYC scan).
    document_max_bytes: int = 10 * 1024 * 1024  # 10 MB

    # --- risk banding ---------------------------------------------------------
    # Score >= high -> "high"; >= medium -> "medium"; else "low". Used to band
    # screening runs and cases server-side (mirrors the UI's defaults).
    risk_high_threshold: float = 0.85
    risk_medium_threshold: float = 0.6
    # Alerts add a fourth "critical" tier above "high" (see severity_band).
    alert_critical_threshold: float = 0.9

    def risk_band(self, score: float) -> str:
        if score >= self.risk_high_threshold:
            return "high"
        if score >= self.risk_medium_threshold:
            return "medium"
        return "low"

    def severity_band(self, score: float) -> str:
        """Alert severity (4 tiers) from a 0..1 score — critical|high|medium|low."""
        if score >= self.alert_critical_threshold:
            return "critical"
        if score >= self.risk_high_threshold:
            return "high"
        if score >= self.risk_medium_threshold:
            return "medium"
        return "low"

    # --- case SLA (operations / MIS, issue #297) ------------------------------
    # The case SLA is **server-owned and tiered** (no flat 72h client constant):
    # a higher-risk case is due sooner. The window is the time-to-disposition
    # allowed from the case's creation, keyed by the SLA tier derived from the
    # case risk band (``case_sla_tier``). Hours are config so a compliance owner
    # can tune them without a code change; the computed ``slaDueTs`` / ``overdue``
    # are surfaced on every case (``repository.to_case_out``).
    case_sla_critical_hours: int = 24
    case_sla_high_hours: int = 48
    case_sla_medium_hours: int = 72
    case_sla_low_hours: int = 72

    def case_sla_tier(self, risk: str) -> str:
        """Map a case risk/severity band onto an SLA tier name.

        Cases carry a 3-band ``risk`` (high|medium|low); a ``critical`` severity
        (from the source alert) maps to the tightest tier. Unknown values default
        to the most lenient tier so an SLA is never *tighter* than the data
        warrants."""
        r = (risk or "").lower()
        if r == "critical":
            return "critical"
        if r == "high":
            return "high"
        if r == "medium":
            return "medium"
        return "low"

    def case_sla_window_ms(self, tier: str) -> int:
        """Time-to-disposition window (epoch-ms) for an SLA tier."""
        hours = {
            "critical": self.case_sla_critical_hours,
            "high": self.case_sla_high_hours,
            "medium": self.case_sla_medium_hours,
            "low": self.case_sla_low_hours,
        }.get(tier, self.case_sla_low_hours)
        return hours * 3_600_000

    # --- transaction monitoring (Module C, ADR 0007) --------------------------
    # Thresholds for the pilot typology rules. Tunable via env; no magic numbers
    # buried in code. Window is relative to the latest transaction in scope.
    monitoring_window_ms: int = 24 * 3600 * 1000  # 24h
    struct_amount_threshold: float = 10_000.0  # "below the reporting threshold"
    struct_min_count: int = 3  # >= N sub-threshold cash credits in the window
    velocity_min_count: int = 5  # > N transfers in the window ...
    velocity_sum_threshold: float = 50_000.0  # ... summing over this
    # Flagged jurisdictions for the high-risk cross-border rule (ISO-3166 alpha-2).
    high_risk_countries: str = "IR,KP,SY,CU,SD"
    # Max transactions accepted in one ingest batch (guards memory + abuse).
    transaction_ingest_max_rows: int = 10_000

    @property
    def high_risk_country_set(self) -> set[str]:
        return {c.strip().upper() for c in self.high_risk_countries.split(",") if c.strip()}

    # --- configurable rules + simulation ("The Laboratory", ADR 0017) ---------
    # Upper bound on a configurable rule's look-back window — a manager cannot
    # set a window so wide it makes the live read unbounded. Default 90 days.
    max_monitoring_window_ms: int = 90 * 24 * 3600 * 1000  # 90 days
    # Default history span a dry-run simulation replays when no explicit window is
    # given (the proposal's "replay 90+ days of history to predict alert volume").
    simulation_default_days: int = 90
    # Cap on transactions a single simulation scans (guards memory; the response
    # reports the scanned counts so truncation is visible, like ctr_repo).
    simulation_max_txns: int = 200_000

    # --- graph / network link analysis (Module C, issue #315, ADR 0016) -------
    # The shared-counterparty graph surfaces hidden links between accounts. A
    # counterparty shared by >= this many distinct customers is a "funnel" — a
    # cross-account fan-out that raises a ``shared_counterparty_network`` alert at
    # ingest. Tunable per deployment; no magic number in code.
    network_funnel_min_customers: int = 3
    # Default and maximum BFS depth for a customer ego-network read (bounds the
    # subgraph the analyst pulls so a dense hub can't return the whole book).
    network_ego_depth: int = 2
    network_ego_max_depth: int = 4
    # Hard cap on nodes returned in one graph read (truncation is surfaced).
    network_max_nodes: int = 300
    # Cap on networks listed in the overview (highest-risk first).
    network_overview_limit: int = 25
    # How many customer/transaction rows the graph builder loads. At pilot volumes
    # the whole linked book fits in memory; a windowed/streamed build is the
    # documented follow-up (ADR 0016) before this bites.
    network_load_limit: int = 5000

    # --- SAR/STR filing (issue #296) ------------------------------------------
    # Statutory window from case confirmation to the SAR/STR filing deadline.
    # filing_due_ts = case-confirmed-ts + this. Default 30 days; an operator can
    # tune it per jurisdiction in .env. The deadline is surfaced with SLA
    # colouring in the case SAR section — it is a clock, not an enforcement gate.
    sar_filing_window_ms: int = 30 * 24 * 3600 * 1000  # 30 days

    # --- CTR / threshold currency reporting (issue #302) ----------------------
    # The OBJECTIVE-reporting stream (parallel to the suspicion-driven SAR): many
    # jurisdictions require an automatic Currency/Cash Transaction Report when a
    # customer's *same-business-day* cash activity meets or exceeds a fixed
    # threshold — volume-driven, independent of any suspicion. During ingest the
    # monitor aggregates ``channel == "cash"`` transactions per customer per
    # business day **per currency** (currencies are never summed); an aggregate
    # >= ``ctr_threshold`` raises (or updates) one CTR obligation for that
    # (customer, business_day, currency). Both the threshold and the
    # filing window are config so a compliance owner can tune them per
    # jurisdiction without a code change. ``filing_due_ts`` = the business day's
    # start (UTC midnight) + ``ctr_filing_window_ms``; the deadline is surfaced
    # with SLA colouring in the CTR queue — a clock, not an enforcement gate.
    ctr_threshold: float = 10_000.0
    ctr_filing_window_ms: int = 15 * 24 * 3600 * 1000  # 15 days
    # --- notifications feed (issue #303) --------------------------------------
    # How close a deadline (case SLA / SAR filing) must be before it surfaces as
    # a "due soon" notification. A deadline already past surfaces as "overdue".
    # Tunable per deployment; a derived feed, no persistence.
    notification_due_soon_ms: int = 24 * 3600 * 1000  # 24h

    # --- async job queue (ARQ / Redis) — readiness only for now (ADR 0007) ----
    # Redis already runs in compose. The transaction monitor runs inline today;
    # this URL is wired so moving it onto an ARQ worker is a config-only change.
    redis_url: str = "redis://redis:6379/0"

    # --- auth (Keycloak JWT) ---------------------------------------------------
    # When false, auth is bypassed (dev/test fallback) and a stub analyst is used.
    auth_enabled: bool = True
    # Issuer (`iss`) the token must carry — the *browser-facing* Keycloak realm URL.
    keycloak_issuer: str = "http://localhost:8081/realms/aml-demo"
    # Where the gateway fetches signing keys. Decoupled from the issuer so the
    # gateway can reach Keycloak on the internal compose network (keycloak:8080)
    # while still validating the external issuer. Empty -> derive from issuer.
    jwks_url: str = ""
    # Optional audience check (Keycloak access tokens usually carry aud="account",
    # so audience verification is off by default).
    keycloak_audience: str = ""

    @property
    def resolved_jwks_url(self) -> str:
        return self.jwks_url or f"{self.keycloak_issuer}/protocol/openid-connect/certs"

    # --- Keycloak admin adapter (user lifecycle, ADR 0008) ---------------------
    # The gateway manages realm users through Keycloak's admin REST API using a
    # confidential service-account client (client-credentials grant) that holds
    # least-privilege realm-management roles — never the master bootstrap admin.
    keycloak_realm: str = "aml-demo"
    # Internal base URL for admin/token calls; empty -> derived from the JWKS
    # URL so it follows the in-compose Keycloak host automatically.
    keycloak_internal_url: str = ""
    keycloak_admin_client_id: str = "gateway-admin"
    # Empty -> the /admin/users surface is disabled (503). Dev value in compose.
    keycloak_admin_client_secret: str = ""

    @property
    def resolved_keycloak_internal_url(self) -> str:
        if self.keycloak_internal_url:
            return self.keycloak_internal_url.rstrip("/")
        return self.resolved_jwks_url.split("/realms/", 1)[0].rstrip("/")

    # --- conversational assistant (ADR 0012) -----------------------------------
    # The assistant is another authenticated client of the gateway: an LLM behind
    # an OpenAI-compatible provider adapter *proposes* tool calls; the registry
    # enforces RBAC + validation + audit deterministically. The API key is
    # env-only (never DB/UI); empty key -> the assistant reports unavailable and
    # the chat socket closes 4503. Everything else still works without it.
    assistant_enabled: bool = True
    openrouter_api_key: str = ""
    # Any OpenAI-compatible /chat/completions endpoint works here (vLLM, Ollama,
    # LiteLLM, ...) — pointing this at an on-prem server is a config-only swap.
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    # Fallback model id; the runtime value is admin-configurable (assistant_config).
    assistant_default_model: str = "anthropic/claude-haiku-4.5"
    # Max provider round-trips per user turn (each tool batch costs one step).
    assistant_max_steps: int = 6
    # How many recent conversation messages are replayed to the provider.
    assistant_history_messages: int = 40
    # Per-request provider timeout (covers the streamed read).
    assistant_request_timeout: float = 90.0
    # Clamp on tool-result JSON fed back to the model (token-cost control).
    assistant_max_result_chars: int = 6000


settings = Settings()
