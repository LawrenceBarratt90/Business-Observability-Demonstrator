# Reference

Detailed feature, API and project-structure reference. For deployment and concepts start with the [README](../README.md); for upgrades see [UPGRADE.md](../UPGRADE.md).

---


Generate realistic customer journeys and observe them in Dynatrace. The repository contains the AppEngine UI, Node.js control plane, and shared manual/agentic container workers.

**In plain English:** describe a checkout, loan application, patient visit, or another business process. The app runs its steps, sends traces and business events to Dynatrace, and lets you demonstrate how failures affect business KPIs. The telemetry is real; customers, transactions, and financial values are simulated.

**Two execution modes:** manual journeys use configured step logic; agentic journeys use a local model for step decisions. Both use shared worker pools, not a permanent process per step. AI-assisted journey creation is separate from agentic execution.

## Use Cases

| Use case | Example |
|---|---|
| Customer demos | Show a retailer's checkout conversion and simulated revenue impact |
| Business observability workshops | Connect a bank's application failures to completion rates and business events |
| AI observability | Inspect model calls, decisions, latency, and genuine rejections in agentic journeys |
| Resilience training | Inject a targeted fault, inspect the affected step, and demonstrate recovery |
| Dashboard prototyping | Build a customer-specific dashboard using representative telemetry before connecting real systems |

This is a demonstration and training tool, not a production transaction processor or a guarantee of automated remediation.

## Features

| Feature | Purpose |
|---|---|
| Journey templates and generation | Start with a template or generate a customer-specific flow |
| Shared manual and agentic workers | Run many configured journeys without one permanent process per step |
| Durable journey scheduling | Persist load settings, checkpoints and stop/start state across restarts |
| Dynatrace observability | Export linked step/model spans and correlated business events |
| Business-aware chaos | Target a specific logical journey step and retain truthful failure outcomes |
| AppEngine UI | Manage journeys, inspect logical services and build dashboards in Dynatrace |

---

## Deploy and Operate

### Choose your path

| Situation | Go to |
|---|---|
| New host | [First Install](#first-install) |
| Host still on the legacy per-step backend (`bizobs-server.service` active) | [UPGRADE.md, Path A](UPGRADE.md#2-path-a-legacy-host--pooled-containers) |
| Already on pooled containers, want the latest version | [UPGRADE.md, Path B](UPGRADE.md#3-path-b-update-an-existing-pooled-install) |
| Something failed or the disk is full | [UPGRADE.md, recovery and housekeeping](UPGRADE.md#7-quick-recovery-table) |

### First Install

Requirements: a Linux host with systemd and local sudo access; Node.js 22.13+ and npm; Git and curl; Docker available to your user; Docker Compose 2.24.4+; and a Dynatrace SaaS tenant with AppEngine/Grail and outbound HTTPS access. Install Ollama and run `ollama pull llama3.2:1b` first. The installer reuses its model files in a container; set `BIZOBS_CANARY_MODEL_DIR` if they are not under `$HOME/.ollama/models`. See the [capacity runbook](CONTAINERIZATION.md) before choosing host size or load rates.

Have a native trace/event ingest token, EdgeConnect OAuth credentials, AppEngine deploy OAuth credentials, and a separate platform token (`dt0s16`) ready. Automatic service tagging requires `openpipeline:events.smartscape:ingest`, `storage:spans:read`, and `storage:buckets:read` on that platform token. The installer prompts locally with hidden input and stores the authoritative token at `.canary-secrets/dynatrace-smartscape-token` (0600) inside a private directory (0700). A restricted runtime copy (0640) is mounted into the non-root controller through its secret group. It is never substituted for the collector/publisher's trace-ingest token.

For unattended deployment, set `BIZOBS_SMARTSCAPE_TOKEN_FILE` to an existing private credential file; bootstrap copies it into the same restricted storage without printing it. Never put secrets in shell arguments, Git, or images. Cloning the private Internal repository requires GitHub access. Tag configuration and service discovery also require dtctl installed and authenticated to the same tenant with settings-management and span-query permissions; the Smartscape credential is separate from dtctl authentication.

```bash
git clone https://github.com/LawrenceBarratt90/Business-Observability-Demonstrator-Internal.git
cd Business-Observability-Demonstrator-Internal
chmod +x bizobs
./bizobs doctor
./bizobs install
```

`doctor` checks local prerequisites without changing the deployment. `install` runs the credential/EdgeConnect/AppEngine bootstrap if needed, builds and starts an isolated preflight stack, then migrates the host to containers. It backs up existing state and tests copies of saved journeys before handing over port 8080, with automatic rollback if activation verification fails. Local sudo may be needed during bootstrap and the systemd handoff; run as your normal user, not with `sudo ./bizobs install`.

The temporary host backend must run as `bizobs-server.service` so the handoff and rollback have a known owner. An existing unmanaged `npm start` process must be moved to that service before migration. Installation on this existing host has been verified; a clean-machine end-to-end install remains unverified.

Afterward open Dynatrace → Apps → Business Observability Demonstrator. In Settings → Config, use the host’s private IP, port `8080`, and the configured protocol, then Test.

If hosting the optional public access-request page, its DNS A record must point to the current demonstrator host, and the reverse proxy must present a publicly trusted certificate for that hostname. Validate HTTPS before accepting provisioning requests; never ask users to bypass certificate or HSTS warnings. A working local controller does not prove that public DNS is pointing at it.

### First Demo

1. Choose a Template Library journey or create one for your customer; review its company, domain, industry, steps, and simulated KPIs.
2. Select manual or agentic execution and start the journey at a low load rate.
3. Check its logical services, traces, and business events in Dynatrace, then open or generate a business dashboard.
4. Inject a fault into one step, compare the impact, and revert it to demonstrate recovery. Model rejections are valid failed outcomes, not infrastructure success.
5. Stop the journey when finished. Shared workers stay running for other journeys.

UI creation starts a healthy runtime baseline: pasted semantic faults, step error flags, and enabled chaos directives are made inactive while their definitions are retained. Use the chaos controls afterward to inject a fault deliberately. Explicit one-off API execution retains its requested outcomes. Dynatrace detects services after their steps execute; service discovery and primary-tag enrichment now retry automatically in the controller. End users do not need a terminal command. Ingestion and indexing are asynchronous, so allow the Services view time to refresh.

### Daily Use

```bash
./bizobs doctor                 # check host prerequisites; no deployment changes
./bizobs status                 # active journeys, logical services, containers
./bizobs logs                   # controller and scheduler logs
./bizobs logs agentic-worker    # one component
./bizobs update                 # back up the database, then rebuild/restart from this checkout; no Git pull
./bizobs backup                 # save a compressed database backup on demand
./bizobs upgrade                # fast-forward Internal main, then update
./bizobs restart controller     # recreate only the controller
./bizobs ui                     # build/deploy the AppEngine UI
./bizobs tags --configure       # hidden prompt to store or rotate the Smartscape credential
./bizobs tags                   # configure scoped primary Grail tag mappings in the dtctl tenant
./bizobs tags --check           # verify those mappings without changing settings
./bizobs tags --sync            # apply tag-only updates to already detected service nodes
./bizobs rollback               # guarded return to the previous host service
```

`upgrade` refuses to pull when the worktree has local changes (nothing is changed when it refuses; commit or back up first). The full upgrade, verification and rollback procedure is in [UPGRADE.md](UPGRADE.md). Bump `app.version` in `app.config.json` before each UI release. For pooled journeys, the UI’s **Start Journey / Stop Journey** controls act on the entire journey; shared workers remain running.

Always manage production with `./bizobs`. It selects both the base and local-production Compose files. Do not run the canary-only Compose command against production or start the old systemd service while containers own the journeys. Backups, credentials, scheduler state, and the event outbox are private local data and must not be committed.

The long-form [deployment and capacity runbook](CONTAINERIZATION.md) records supported workload limits, recovery and rollback behavior, and what remains unproven. Credential scopes and Dynatrace configuration are in [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md).

### Service Primary Tags

Each executed logical step exports `primary_tags.company`, `primary_tags.journey_type`, `primary_tags.domain`, and `primary_tags.industry` as OpenTelemetry resource attributes. Values are lowercase with non-alphanumeric characters replaced by underscores; missing metadata becomes `unknown`. These belong to the logical step service, not the shared worker process.

Generate Services registers a healthy-baseline durable journey without waiting for a synchronous trial run. It deactivates pasted fault controls in the runtime copy, leaving the original input and fault blueprint unchanged. Later deliberate injections and genuine model rejections remain failed executions in traces, events, and counters. Explicit one-off API callers can set `registerOnly: false`; legacy audited UI requests are treated as registration requests when no mode is supplied.

Workers also emit normalized `bizobs.primary.*` source fields. `./bizobs tags` uses dtctl to install four scoped `builtin:openpipeline.primary-grail-tag` mappings, preserving source fields and refusing conflicting tenant rules. Run it once per tenant with settings read/write permissions. Extraction was verified with a probe that emitted no pre-filled primary tags.

The production controller automatically discovers executed BizObs service IDs and submits partial Smartscape updates containing only the four tags, without changing names, relationships, security context, or lifetime. It retries discovery every 15 seconds, avoids overlapping queries and duplicate updates, and exposes status at `/api/service-tags/status`. It uses the mounted platform credential and the configured tenant directly, not host-side dtctl. `./bizobs tags --sync` remains an operator repair tool, not a required journey-creation step. Keep tokens in private local configuration, never in chat or Git. Historical spans are not rewritten.

### Linked Traces

The scheduler emits a queued-run root (or an HTTP entry span for one-off execution) and starts step 1. Production then uses real HTTP handoffs: after a completed step is checkpointed, the scheduler authorizes that logical service to POST to the next service's `/v1/services/<service>/process` endpoint. The outbound CLIENT span belongs to the preceding step; the next step's SERVER span uses that client as its parent. Returned context is checkpointed before the following handoff. Agentic model calls remain children of their step.

A six-step manual journey therefore has five real next-step outbound calls. Step 6 is terminal and correctly has no next-step call. Workers still share bounded Node/Python containers; this is not a return to one permanent process per step. Handoffs validate adjacent step identities, use fixed internal worker URLs, enforce deadlines and concurrency, and preserve genuine downstream failures.

The controller maintains the Smartscape calling map automatically by joining actual CLIENT and SERVER spans, including worker-owned outbound spans. It persists only observed `calls` using detected IDs and original timestamps. The map includes step 1-to-2 through step 5-to-6 relationships, plus scheduler control calls; it is not fabricated from the definition. Use fresh traces and the new Services view (`dt.smartscape.service`); Grail parent links use `span.parent_id`. Old time windows can still contain the earlier scheduler-only topology.

## Architecture

```text
Dynatrace AppEngine UI
	| EdgeConnect
	v
Controller :8080 ---- PostgreSQL scheduler/state
	|                     |
	|                manual / agentic queues
	|                  /             \
	|          Node worker pool   Python/LangGraph pool ---> Ollama
	|                  \             /
	+------------ OTLP collector ----+----> Dynatrace
	+------------ durable event publisher --> Dynatrace
```

---

## AI Agent Hub

The Agent Hub (Step 4 in the UI) provides four specialized AI agents powered by an LLM backend (Ollama).

### Nemesis — Chaos Agent
Controlled chaos injection with LLM-powered recipe selection.

- **7 chaos recipes**: `enable_errors`, `increase_error_rate`, `slow_responses`, `disable_circuit_breaker`, `disable_cache`, `target_company`, `custom_flag`
- **Per-service targeting**: Errors only affect the targeted service — other services remain healthy
- **Configurable intensity**: Scale 1–10 maps to 10%–100% error rates
- **Auto-revert**: Configurable duration timers automatically restore healthy state
- **Safety lock**: Max concurrent faults limit
- **Dynatrace events**: Every chaos injection sends a `CUSTOM_DEPLOYMENT` event with `[ROOT CAUSE]` metadata

### Fix-It — Remediation Agent
Autonomous problem detection, diagnosis, and remediation.

- **Full pipeline**: Detect → Diagnose → Propose Fix → Execute → Verify → Learn
- **Dynatrace-aware**: Queries DT problems, logs, metrics, and topology for diagnosis
- **7 fix types**: `disable_errors`, `reset_feature_flags`, `reduce_error_rate`, `enable_circuit_breaker`, `enable_cache`, `disable_slow_responses`, `send_dt_event`
- **LLM agent loop**: Function calling for intelligent decision-making
- **Learning**: Records outcomes to Librarian for future reference

### Librarian — Operational Memory
Persistent knowledge store for the AI agent ecosystem.

- **Vector store**: Similarity search across past incidents
- **History store**: Chronological event timeline
- **Records**: Chaos events, reverts, DT problems, diagnoses, fixes, outcomes
- **LLM-powered learning**: Generates insights from incident history
- **Librarian Dashboard**: Modal overlay on the Demonstrator Dashboards page — Ollama analyses your full incident history and renders an AI Summary, colour-coded Stats Cards, severity-tagged Insights, Detected Patterns, and a scrollable Event Timeline. Falls back to raw-data analysis when Ollama is cold.

### Dashboard — AI Dashboard Deployer
One-click Dynatrace dashboard deployment.

- **Pre-built dashboards**: Generate from journey configurations
- **AI-generated**: LLM creates custom dashboard JSON
- **Deployment**: Via Dynatrace Document API (OAuth or API token auth)

---

## Auto-Load System

Once services are running, the auto-load system automatically generates realistic traffic:

- **30–60 journeys/minute** per active company
- **Zero interaction required** — starts automatically when services come online
- **Service watcher**: Polls for new/removed companies every 10 seconds
- **Randomized profiles**: 10 customer profiles across 4 priority levels
- **Tracks metrics**: Iterations, successes, and errors per company
- **Stops automatically** when services are shut down

---

## Chaos Injection & Feature Flags

### Per-Service Isolation
Each child service fetches its own feature flags from the main server (`GET /api/feature_flag?service=<name>`). Only services with explicit overrides receive elevated error rates.

### Key Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/feature_flag` | Get global + per-service flags |
| `POST` | `/api/feature_flag` | Set global or targeted (`targetService`) overrides |
| `DELETE` | `/api/feature_flag/service/:name` | Remove a per-service override |
| `POST` | `/api/remediation/feature-flag` | Set remediation flags + send DT event |

### Persistence
- Feature flag overrides → `.chaos-state.json` (restored on startup)
- Service port assignments → `.port-allocations.json` (restored on startup)
- Dynatrace credentials → `.dt-credentials.json` (restored on startup)

---

## Dynatrace Integration

### Event Ingestion
Every chaos injection and remediation action sends a `CUSTOM_DEPLOYMENT` event to Dynatrace with rich metadata:
- `deployment.project`, `deployment.name`, `deployment.version`
- `dt.event.is_rootcause_relevant: true`
- `dt.event.description` with `[ROOT CAUSE]` or `[REMEDIATION]` prefixes

### DT API Proxy
Agents query Dynatrace through local proxy endpoints:

| Endpoint | DT API |
|----------|--------|
| `/api/dt-proxy/problems` | Problems v2 |
| `/api/dt-proxy/events` | Events v2 |
| `/api/dt-proxy/metrics` | Metrics v2 |
| `/api/dt-proxy/entities` | Entities v2 |
| `/api/dt-proxy/logs` | Logs v2 |

### OneAgent Metadata
Each child service gets Dynatrace environment variables:
- `DT_APPLICATION_ID`, `DT_CUSTOM_PROP`, `DT_TAGS`, `DT_CLUSTER_ID`
- Release metadata for version tracking

### Authentication
- **OAuth SSO**: Dynatrace Sprint SSO via `simple-oauth2` (authorization code grant)
- **API Token**: Direct token auth for event ingestion
- **UI Config**: ⚙️ Settings modal for credential management

### Monaco Config-as-Code

```bash
# Automated deployment via Settings API
npm run configure:dynatrace

# Or via Monaco CLI
npm run configure:monaco
```

Deploys: OneAgent features, capture rules, service naming, OpenPipeline pipelines & routing.

---

## UI Overview

### 5-Tab Wizard + Engine Pages

| Tab/Page | Description |
|-----|-------------|
| 🏠 **Welcome** | Application overview and getting-started guide |
| **Step 1: Customer Details** | Company name, domain, industry type input |
| **Step 2: Generate Prompts** | AI/Copilot prompt generation for journey creation |
| **Step 3: Generate Data** | Journey simulation controls, data generation, LoadRunner integration |
| 🤖 **Step 4: AI Agent Hub** | Nemesis / Fix-It / Librarian / Dashboard agent controls |
| 📊 **Demonstrator Dashboards** | DQL-powered dashboard presets (Security, DI, Infra) + 📚 Librarian modal overlay |
| 🏭 **Solutions** | 55+ industry verticals with clickable demo journeys and Dynatrace capability mapping |
| 🎯 **Demo Guide** | Interactive walkthrough paths (Quick Start, Chaos & Fix-It, Traces, Platform, LiveDebugger) |

### Additional UI Elements
- **Saved Prompts Sidebar** (left panel): Save/load/duplicate/delete/export/import journey configs. 110+ pre-built + user-saved configs.
- **Service Status Dropdown** (top-right): Live service status with refresh.
- **Dynatrace Settings Modal**: Configure DT environment URL + API token from the UI.

---

## Technical Stack

| Component | Technology |
|-----------|-----------|
| **Runtime** | Node.js v22+ (ESM modules) |
| **Framework** | Express.js 4 + Socket.IO 4 |
| **AI Agents** | TypeScript → compiled to `dist/` |
| **LLM Backend** | Ollama (llama3.2) |
| **Observability** | Dynatrace OneAgent + OpenTelemetry SDK (otel.cjs) |
| **AppEngine UI** | React 18 + Dynatrace Strato components |
| **Auth** | OAuth 2.0 (client_credentials + authorization code) |

---

## Project Structure

```
├── server.js                    # Main application server (~4,700 lines, 100+ endpoints)
├── package.json                 # business-observability-engine
├── otel.cjs                     # OpenTelemetry bootstrap (auto-loaded by child services)
│
├── agents/                      # TypeScript AI agent source
│   ├── nemesis/                 # Chaos injection agent
│   ├── fixit/                   # Auto-remediation agent
│   └── librarian/               # Operational memory agent
├── dist/                        # Compiled TypeScript output
│
├── tools/                       # TypeScript tool libraries
│   ├── chaos/                   # 7 chaos recipes
│   ├── dynatrace/               # DT API wrappers + LLM tool definitions
│   └── fixes/                   # 7 fix type implementations
├── utils/                       # LLM client, config, logger, OpenTelemetry
│
├── routes/                      # 20+ Express route modules
│   ├── journey-simulation.js    # Full journey simulation engine
│   ├── oauth.js                 # Dynatrace OAuth SSO
│   ├── mcp-server.js            # MCP (Model Context Protocol) server
│   ├── ai-dashboard.js          # AI dashboard generation
│   ├── pdf-export.js            # PDF export
│   ├── loadrunner-*.js          # LoadRunner integration
│   └── ...                      # Journey, simulate, metrics, steps, flow, config, proxy
│
├── services/                    # Core service infrastructure
│   ├── service-manager.js       # Dynamic service creation + OTel child spawning
│   ├── dynamic-step-service.js  # ESM entry for child service template
│   ├── auto-load.js             # Auto-load watcher
│   ├── port-manager.js          # Port allocation + persistence (8081–8740)
│   ├── service-runner.js        # ESM entry for individual service spawner
│   └── ...                      # Child-caller, event service, metrics service
│
├── middleware/                   # Express middleware
│   └── dynatrace-metadata.js    # DT metadata injection/propagation
│
├── public/                      # Frontend
│   └── index.html               # Single-page UI (~10,800 lines)
│
├── saved-configs/               # 110+ persisted journey configs (pre-built templates + user-saved)
├── dynatrace-monaco/            # Monaco v2 config-as-code project
├── dynatrace-workflows/         # Self-healing workflow JSON
├── dashboards/                  # Saved dashboard presets + generated dashboards
├── data/                        # Field definitions (4800+ lines across all verticals)
├── loadrunner-tests/            # LoadRunner scenarios by industry
├── memory/                      # Vector + history stores for Librarian
├── prompts/                     # AI prompt templates (system context, DQL, dashboards)
├── scripts/                     # Operational scripts (deploy, simulate, autostart)
├── k8s/                         # Kubernetes deployment manifests
├── logs/                        # Application + continuous-generation logs
│
├── .chaos-state.json            # Persisted chaos/feature flag state
├── .dt-credentials.json         # Persisted Dynatrace credentials
└── .port-allocations.json       # Persisted port-to-service mappings
```

---

## API Route Summary

| Mount | Purpose |
|-------|---------|
| `/api/journey-simulation` | Full journey simulation engine |
| `/api/journey` | Journey CRUD |
| `/api/simulate` | Basic simulation |
| `/api/metrics` | Metrics endpoints |
| `/api/steps` | Step management |
| `/api/flow` | Flow visualization |
| `/api/config` | Copilot prompt generation |
| `/api/nemesis` | Nemesis chaos agent API |
| `/api/fixit` | Fix-It remediation agent API |
| `/api/librarian` | Librarian memory agent API |
| `/api/librarian/analyze` | Ollama-powered Librarian Dashboard analysis |
| `/api/ai-dashboard` | AI dashboard generation |
| `/api/pdf` | PDF export |
| `/api/mcp` | MCP (Model Context Protocol) server |
| `/api/autonomous` | Autonomous agent orchestration |
| `/api/workflow-webhook` | Dynatrace workflow webhook receiver |
| `/api/business-flow` | Business flow configuration |
| `/api/loadrunner` | LoadRunner integration |
| `/api/loadrunner-service` | LoadRunner service management |
| `/api/oauth` | Dynatrace OAuth SSO |
| `/api/service-proxy` | Service proxy |
| `/api/feature_flag` | Feature flag management |
| `/api/remediation/*` | Remediation flag management |
| `/api/dt-proxy/*` | Dynatrace API proxy |
| `/api/dynatrace/*` | Dashboard deployment, connection test |
| `/api/admin/*` | Service management, config persistence, credentials |

---

## Development Commands

```bash
npm run dev                     # Run the legacy development server
npm run build:agents            # Compile TypeScript agents
npm run configure:dynatrace     # Deploy DT config via Settings API
npm run configure:monaco        # Deploy DT config via Monaco CLI
```

Production operations use `./bizobs`; the systemd and `update-any-machine.sh` commands are legacy-host maintenance and must not be used while the container deployment owns the journeys.

---

## Demo Walkthrough

Use [First Demo](#first-demo) above for the short workflow. The [Business Guide](BUSINESS-GUIDE.md) covers audience-specific use cases; the [Technical Guide](TECHNICAL-GUIDE.md) covers credentials, telemetry, primary tags, and recovery.

---

**Built on Dynatrace SaaS — Grail, DPS & Dynatrace Intelligence**
Demonstrating advanced business observability with AI-powered chaos engineering and automated remediation.
