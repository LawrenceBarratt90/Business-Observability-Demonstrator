# Upgrade Guide

How to move a host to the current pooled-container release, keep it up to date, and recover when something fails. For day-to-day commands see the [README](README.md); for capacity history see [CONTAINERIZATION.md](CONTAINERIZATION.md).

Last verified end to end: 2026-11-11 on an 8 vCPU / 32 GB Linux host (legacy host server → pooled containers, 7 journeys, one agentic).

## 1. Which path are you on?

```bash
systemctl is-active bizobs-server        # active = legacy host backend is running
curl -s localhost:8080/api/loadrunner-service/status | grep -o '"durable":[a-z]*'
```

| You see | You are on | Go to |
|---|---|---|
| `bizobs-server` active, no `"durable":true` | Legacy host backend (one process per step) | [Path A](#path-a-legacy-host--pooled-containers) |
| `"durable":true`, `bizobs-server` inactive/disabled | Pooled containers (current) | [Path B](#path-b-update-an-existing-pooled-install) |
| Neither responds | Nothing running | `./bizobs install` (see README) |

What changes between the two:

| | Legacy host backend | Pooled containers |
|---|---|---|
| Runtime | One Node/Python process and port per step | Shared worker containers, one logical service per step |
| Memory | About 0.7–1 GB per journey (6 processes) | About 0.6 GB for the whole worker stack, plus about 2 GB for the model |
| Journey limit | Roughly 12–15 on a 32 GB host | 100 journeys; 16 manual and 2 agentic executions at once |
| State | `.journey-loads.json`, `.service-state.json` | PostgreSQL `bizobs_production` |
| Python `.venv` / `python-agent/` | Used (agentic steps) | Not used |

## 2. Path A: legacy host → pooled containers

### Before you start

- [ ] `bizobs-server.service` is active. A bare `npm start` process cannot be handed off.
- [ ] `ollama list` shows `llama3.2:1b`, or `BIZOBS_CANARY_MODEL_DIR` points at the model directory.
- [ ] You are logged in as your normal user, not root, and local `sudo` is available.
- [ ] You accept a short interruption: the host server stops at handoff and journeys restart in the pool.

`./bizobs` checks the rest for you: prerequisites, at least 15 GB free for the Docker and repository volumes (override with `BIZOBS_MIN_FREE_GB`), and the credentials. If a check fails it stops before changing anything and says what to fix.

### What carries over

Only **saved journey load definitions** are imported (they are written to `logs/local-cutover-<id>/`). Running per-step processes are not migrated. After cutover each journey runs as logical services, so the inventory count goes up (42 processes became 121 logical services in the verified run). Check afterwards that every journey you expect is listed.

### Steps

```bash
cd Business-Observability-Demonstrator
./bizobs deploy
```

That is the whole upgrade. `deploy` backs up configuration and load definitions, rebuilds an isolated canary stack, replays copies of every saved journey against it, and only then stops the host server and starts the pooled controller on port 8080. Expect 10–15 minutes.

It is safe to run again after any interruption:

- **Failure before the handoff** (credentials, preflight, canary build): the host service is untouched. Fix the cause and run `./bizobs deploy` again. Staged configuration is reused.
- **Failure after the handoff**: the script restores the host service by itself, then retries once automatically. If the second attempt also fails the host stays on the legacy service.
- The full output of each run is saved to `~/.local/state/bizobs/migration-<timestamp>.log`, outside `logs/` so log cleanup cannot erase it.

### Verify

`deploy` ends by printing `./bizobs status`. Pass criteria:

- `durable: true` and every expected journey listed with `errors: 0` and `uncertain: 0`.
- Each journey shows `stepsCount: 6`. Agentic journeys show `executionBackend: agentic-pool` and at least one success (they run about once a minute).
- All containers healthy: controller, scheduler, manual-worker, agentic-worker, event-publisher, collector, postgres, model.
- `systemctl is-enabled bizobs-server` returns `disabled`.

Then open the Dynatrace app and confirm traces and logical services for a journey.

### Roll back

```bash
./bizobs rollback
```

This stops the pooled owners, cancels their runs, and restarts `bizobs-server`. Backups stay in `logs/local-cutover-*` and `.canary-secrets/`. Do not start the old unit by hand while containers own the journeys, and never run both together.

### Verify

```bash
./bizobs status
```

Pass criteria:

- `durable: true` and every expected journey listed with `errors: 0` and `uncertain: 0`.
- Each journey shows `stepsCount: 6`. Agentic journeys show `executionBackend: agentic-pool` and at least one success (they run about once a minute).
- All containers healthy: controller, scheduler, manual-worker, agentic-worker, event-publisher, collector, postgres, model.
- `systemctl is-enabled bizobs-server` returns `disabled`.

Then open the Dynatrace app and confirm traces and logical services for a journey.

### Roll back

```bash
./bizobs rollback          # or: bash scripts/local-container-cutover.sh rollback
```

This stops the pooled owners, cancels their runs, and restarts `bizobs-server`. Backups stay in `logs/local-cutover-*` and `.canary-secrets/`. Do not start the old unit by hand while containers own the journeys, and never run both together.

## 3. Path B: update an existing pooled install

```bash
git status --short            # must be clean for `upgrade`
./bizobs upgrade              # fast-forward Internal main, then rebuild and restart
./bizobs status               # verify
```

Before it rebuilds anything, `update` checks free disk space and saves a PostgreSQL backup to `~/.local/state/bizobs/backups/` (the last 7 are kept). If either step fails nothing is changed. Take a backup on demand with `./bizobs backup`.

- Use `./bizobs update` to rebuild from the current checkout without pulling.
- `upgrade` refuses to run on a dirty checkout. Commit or back up local changes first. Nothing is changed when it refuses.
- If the UI changed, raise `app.version` in `app.config.json`, then run `./bizobs ui`.
- Always manage production through `./bizobs`. It selects both Compose files. Running the canary-only Compose file against a migrated host can recreate production services with the wrong configuration.
- Persistent state (PostgreSQL, event outbox, `.canary-secrets/`) survives `update`. Never delete Docker volumes as a routine fix.

## 4. Fixed in this release (symptoms to recognize)

| Symptom | Cause | Status |
|---|---|---|
| UI error *"Agentic child service did not start for …"* on the legacy backend | `.venv` was empty and system `python3` lacked `uvicorn`, `fastapi`, `langgraph`, so every step process exited at once | Not applicable after Path A. On a legacy host rollback, rebuild `.venv` with `uv venv .venv && uv pip install --python .venv/bin/python -r python-agent/requirements.txt` |
| Install stops with *"Trace-ingest permission check failed: HTTP 400"* | `prepare-canary-telemetry.js` built `//api/v2/otlp` for a tenant URL with no path; Dynatrace rejects the empty path segment | Fixed in `scripts/prepare-canary-telemetry.js` |
| Every agentic step returns HTTP 502; the cutover preflight fails on the agentic journey | The event publisher accepted only trace flags `00`/`01`, but the newer OpenTelemetry SDK sends `03` (valid W3C) | Fixed in `workers/telemetry/event-publisher.mjs`. The 502 now logs a traceback in `./bizobs logs agentic-worker` |
| `python-agent/requirements.txt` could not be installed | `opentelemetry-sdk==1.29.0` conflicted with `opentelemetry-instrumentation-langchain==0.50.1` | Pins now match `workers/agentic/requirements.txt` |
| Disk full (98%) with `/var/log/dynatrace/oneagent/nodejs` at 30 GB or more | OneAgent writes one log file per Node process; the legacy server spawned hundreds of thousands | See [Housekeeping](#5-housekeeping) |

These fixes need the worker and publisher images rebuilt. `./bizobs update` does that.

## 5. Housekeeping

Check disk before any upgrade: `df -h /` (keep 10 GB or more free).

```bash
# Old OneAgent Node logs from dead processes (keeps the last 2 days and anything still being written)
sudo find /var/log/dynatrace/oneagent/nodejs -type f -name 'ruxitagent_node_*.log*' -mtime +2 -delete

# Docker build cache (regenerable; the next rebuild is slower)
docker builder prune -af
```

Review before deleting images: base images and `bizobs-main:latest` are needed for rebuild and for rollback.

## 6. Capacity guidance (8 vCPU / 32 GB host)

- Pooled workers are not the limit. The model is: agentic steps run on CPU, so agentic concurrency is capped at 2 and each journey runs about once a minute.
- Run one copy of the model. The model container is the one the pool uses. A separate host `ollama serve` holds another 2–3 GB for nothing once you are pooled.
- Manual journeys scale to the configured limit of 100 journeys and 16 concurrent executions. The 100-journey sustained profile has not been re-certified since real HTTP handoffs were added; run `node scripts/canary-capacity.js` before promising a number to a customer.
- `GET /api/loadrunner-service/status` returns HTTP 429 when the journey limit or the memory budget is exhausted.

## 7. Quick recovery table

| Problem | First action |
|---|---|
| Controller not responding | `./bizobs status`, then `./bizobs logs`, then `./bizobs restart controller` |
| One worker unhealthy | `./bizobs restart agentic-worker` (or `manual-worker`, `scheduler`) |
| Agentic steps fail | `./bizobs logs agentic-worker` and `./bizobs logs model`; a model rejection is a valid failed outcome |
| Migration failed | Read the newest `~/.local/state/bizobs/migration-*.log`, fix the cause, run `./bizobs deploy` again |
| Need the old host backend back | `./bizobs rollback` |
