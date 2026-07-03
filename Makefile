# AML Platform — task runner (Linux/mac/WSL). Windows users: use scripts/dev.ps1.
COMPOSE = docker compose

.PHONY: help up-screening up-all down logs ps health smoke build test test-ui verify

help:
	@echo "up-screening  - ES + yente + redis + gateway"
	@echo "up-all        - every service (--profile all)"
	@echo "down          - stop, keep volumes"
	@echo "logs svc=yente- tail one service"
	@echo "ps / health   - status / poll healthchecks"
	@echo "smoke         - screening smoke test (global + local list)"
	@echo "build         - build the gateway image"
	@echo "test          - run gateway unit tests (uv)"
	@echo "test-ui       - run analyst UI unit tests (vitest)"
	@echo "verify        - full fast gate (smoke + gateway + ui + compose)"

up-screening:
	$(COMPOSE) --profile screening --profile apps up -d --build

up-all:
	$(COMPOSE) --profile all up -d --build

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f $(svc)

ps:
	$(COMPOSE) ps

health:
	$(COMPOSE) ps
	@curl -s -f http://localhost:8000/healthz  >/dev/null && echo "yente: OK"   || echo "yente: not ready"
	@curl -s -f http://localhost:8080/health   >/dev/null && echo "gateway: OK" || echo "gateway: not ready"

smoke:
	@echo "== yente /match/all (global) =="
	@curl -s -X POST http://localhost:8000/match/all -H 'Content-Type: application/json' \
	  -d '{"queries":{"q1":{"schema":"Person","properties":{"name":["Vladimir Putin"],"birthDate":["1952"]}}}}'
	@echo "\n== gateway /screen (local list) =="
	@curl -s -X POST http://localhost:8080/screen -H 'Content-Type: application/json' \
	  -d '{"name":"Demo Watchlist Person"}'

build:
	$(COMPOSE) build gateway

test:
	cd services/gateway && uv run pytest -q

test-ui:
	cd apps/analyst_ui && npm ci && npm test

verify:
	./scripts/verify.sh
