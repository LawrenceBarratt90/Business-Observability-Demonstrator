# Technical Guide — Business Observability Demonstrator

> A hands-on guide for engineers, SEs, and developers who want to get the platform running and understand what's under the hood.

> **Deployment:** use `./bizobs` from the repository root. The [README](README.md#deploy-and-operate) has full prerequisites and credential scopes; this guide explains the system and its technical details.

---

## What Is This?

The Business Observability Demonstrator is a two-part system:

1. **The Demonstrator** — A Node.js control plane that schedules customer journeys across bounded manual and agentic worker pools, runs AI agents for chaos injection and auto-remediation, and provides an AI-powered journey generation pipeline via GitHub Models.
2. **The Demonstrator UI** — A Dynatrace AppEngine app (React + Strato) that gives you a single-pane-of-glass inside Dynatrace to control everything, with two distinct pathways: **AI-powered** (GitHub Models) and **Manual** (copy/paste prompts).

The container runtime runs on a Linux host with systemd and Docker Compose. The UI runs inside Dynatrace and reaches the controller through EdgeConnect. The app generates real telemetry for simulated business activity; it does not process real customer transactions. See the [README](README.md) for use cases, a first-demo walkthrough, and the supported commands.

---

<details>
<summary><h2>Architecture Overview</h2></summary>


```text
Dynatrace AppEngine UI
        | EdgeConnect
        v
Controller :8080 ---- PostgreSQL durable scheduler
                            |
                     manual / agentic queues
                       /             \
              Node worker pool   Python/LangGraph pool --> Ollama
                       \             /
                        OTLP collector --> Dynatrace traces
                        Event publisher --> Dynatrace business events
```

</details>

---

## Deployment

Use this sequence for a first install. Do not run `deploy.sh`, `setup.sh`, `npm start`, or Compose commands directly on the production host.

### 1. Prepare

- Use a Linux host with systemd, local sudo access, Docker, and Docker Compose 2.24.4 or newer.
- Install Node.js 22.13 or newer, Git, and curl.
- Install Ollama and download `llama3.2:1b`.
- Have Dynatrace access and the required ingest, Smartscape, EdgeConnect, and AppEngine credentials ready. Exact scopes and supported setup options are in the [README](README.md#first-install).

Run the prerequisite check from the repository root:

```bash
./bizobs doctor
```

### 2. Install

Clone the private repository, then run the installer as your normal user. It prompts for credentials locally; do not put secrets in command-line arguments.

```bash
git clone https://github.com/LawrenceBarratt90/Business-Observability-Demonstrator-Internal.git
cd Business-Observability-Demonstrator-Internal
./bizobs install
```

The installer bootstraps required configuration, preflights the containers, and performs a guarded handoff to the container deployment. It backs up existing state and rolls back if activation checks fail. For an existing host, the legacy `bizobs-server.service` must be running before migration.

### 3. Verify

```bash
./bizobs status
```

Confirm the containers are healthy and the journey/service status is available. For troubleshooting, use `./bizobs logs`.

### 4. Connect the Dynatrace UI

Open **Dynatrace → Apps → Business Observability Demonstrator**. In **Settings → Config**, set:

- Protocol: `HTTP`
- Host: the Linux host's private IP address
- Port: `8080`

Save and test the connection. In **Settings → EdgeConnect**, confirm the tunnel is connected and points to the same private IP. Then complete any remaining items in **Settings → Get Started**. OneAgent is optional for host telemetry; journey traces are sent through the OTLP collector.

Go to **Home**, choose a template, and start a journey at a low rate. Stop it when the demo is complete.

For capacity limits and recovery procedures, see [CONTAINERIZATION.md](CONTAINERIZATION.md). For updates, use `./bizobs update` or `./bizobs upgrade` as described in the [README](README.md#daily-use).

---

<details>
<summary><h2>How It Works</h2></summary>

### Journey Simulation Flow

```
1. User picks a template (e.g. "Healthcare Provider — Patient Care Journey")
   or enters custom company details
                    │
                    ▼
2. Durable scheduler dispatches journey steps to shared worker pools
   logical services identify each journey step; they do not require
   a permanent process or port per step
        ...
                    │
                    ▼
3. Workers execute steps and generate correlated traffic
   - Random customer profiles
   - Realistic timing between steps
   - OTLP traces and business events are exported to Dynatrace
                    │
                    ▼
4. Dynatrace sees:
   - Services in Smartscape topology
   - Business events in BizEvents
   - Traces with full distributed context
   - Custom properties (company, industry, step, revenue, etc.)
```

### The Template Library

110+ pre-built industry journey templates across 55+ verticals in 11 categories:

| Category | Verticals |
|----------|----------|
| **Financial Services** | Banking, Insurance, Financial Services, Payments |
| **Healthcare & Life Sciences** | Healthcare, Pharmaceuticals, Veterinary |
| **Technology** | Cybersecurity, Data Centre, Gaming, Robotics, Semiconductor, Social Media |
| **Retail & Consumer** | Retail, Fashion, Beauty, Food & Beverage, Marketplace |
| **Energy & Utilities** | Energy, EV, Water, Waste, Mining |
| **Transport & Logistics** | Airlines, Logistics, Shipping, Rail, Ride-Hailing, Delivery |
| **Manufacturing & Industrial** | Manufacturing, Industrial, Chemical, Construction |
| **Media & Entertainment** | Media, Music, Publishing, Sports, Lottery |
| **Professional Services** | Consulting, Legal, HR, Advertising, Nonprofit |
| **Government & Public** | Government, Defence, Smart City, ESG |
| **Real Estate & Hospitality** | Real Estate, Hospitality, Space, Agriculture, Fitness |

Each vertical includes 2 pre-built demo journeys. Each template includes: company name, domain, industry type, journey steps with substeps, business metadata (revenue, category, KPIs), and customer profiles.

![For Ui - Settings](Screenshots/template-library.png)


### Logical-Service Chaos Injection

Chaos is injected through **feature flags**, not by killing processes:

Targeted overrides take precedence over a journey's default zero-error settings and do not depend on a step-name pattern matching. Both manual and agentic workers consume targeted error rates. Worker-confirmed injected failures count as failed chaos iterations, not transport uncertainty; malformed or lost responses remain uncertain. At one run per minute, a short 50% injection can legitimately produce no failed sample: use a bounded 100% diagnostic experiment with sufficient duration when verifying the control path.

This tenant requires Smartscape references on custom events, not classic `entitySelector`. Targeted chaos resolves the service's observed ID from automatic discovery and sends `dt.smartscape.service` plus `dt.smartscape_source.id/type`. A target that has not yet been detected is reported as a correlation failure rather than silently creating an environment-level event. HTTP 201 is not enough: event report statuses must be `OK`. Agents load event credentials from the controller state directory. If event correlation or a flag write fails, the experiment must not report success.

```
┌──────────────────────┐     GET /api/feature_flag?service=X     ┌─────────────┐
│  Shared Worker       │ ──────────────────────────────────────► │ Controller  │
│  logical step: X     │ ◄────────────────────────────────────── │ :8080       │
│                      │     { errors_per_transaction: 0.8 }     │             │
│  if (Math.random()   │                                         │ Feature     │
│    < errorRate)      │                                         │ Flag Store  │
│    throw Error()     │                                         └─────────────┘
└──────────────────────┘
```

The Nemesis agent configures faults against a logical service or journey step. Shared workers apply the configured behavior to matching work; unrelated journeys remain unaffected.

7 chaos recipes:
- `enable_errors` — Set error rate (10%–100%)
- `increase_error_rate` — Ramp up existing errors
- `slow_responses` — Add latency
- `disable_circuit_breaker` — Remove resilience
- `disable_cache` — Force cache misses
- `target_company` — Target all services for one company
- `custom_flag` — Set any arbitrary flag

### AI Agent Architecture

```
┌─────────────┐    injects chaos    ┌────────────────┐
│  Nemesis     │ ──────────────────► │ Feature Flags  │
│  (Chaos)     │                     │ (per-service)  │
└──────┬───────┘                     └────────────────┘
       │ records to                          │
       ▼                                     │ errors propagate
┌─────────────┐                              ▼
│  Librarian   │ ◄─── records ────── ┌────────────────┐
│  (Memory)    │                     │ Dynatrace      │
└──────┬───────┘                     │ (Problems,     │
       │ provides context            │  BizEvents)    │
       ▼                             └───────┬────────┘
┌─────────────┐    queries DT API            │
│  Fix-It      │ ◄──────────────────────────┘
│  (Remediate) │
│              │ ── resets flags ──► Feature Flags
│              │ ── sends event ──► Dynatrace
└──────────────┘
```

All agents use **LLM function calling** (via Ollama llama3.2:1b) to decide what actions to take, with rule-based fallbacks when Ollama is unavailable. The Librarian provides persistent memory so agents can learn from past incidents.

#### Librarian Dashboard

The Librarian agent also powers the **Librarian Dashboard** — a modal overlay on the Demonstrator Dashboards page (📚 button). When opened, it:

1. Fetches all history events and vector store stats from the backend
2. Sends the condensed timeline to Ollama for SRE-style analysis (with a 65-second `Promise.race` timeout)
3. Renders: AI Summary, colour-coded Stats Cards, severity-tagged Insights, Detected Patterns, and a scrollable Event Timeline
4. Falls back to raw-data analysis when Ollama is cold or unavailable

Backend endpoints: `GET /api/librarian/history`, `GET /api/librarian/stats`, `POST /api/librarian/analyze`.

### Dynatrace Event Ingestion

Every chaos injection and remediation action sends a `CUSTOM_DEPLOYMENT` event to Dynatrace:

```json
{
  "eventType": "CUSTOM_DEPLOYMENT",
  "title": "💥 Chaos Injection: enable_errors on CheckInAndRegistrationService",
  "entitySelector": "type(SERVICE),entityName.contains(\"CheckInAndRegistrationService\")",
  "properties": {
    "change.type": "chaos-injection",
    "chaos.id": "chaos-1772608582260-3",
    "chaos.type": "enable_errors",
    "chaos.target": "CheckInAndRegistrationService",
    "deployment.source": "nemesis-agent",
    "dt.event.is_rootcause_relevant": "true"
  }
}
```

These events appear as deployment markers on the affected service in Dynatrace, enabling root cause correlation with Dynatrace Intelligence.

</details>

---

<details>
<summary><h2>Key API Endpoints</h2></summary>

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/health` | GET | Controller health |
| `/api/journey-simulation/simulate-journey` | POST | Launch a journey simulation |
| `/api/admin/services/status` | GET | All service statuses |
| `/api/admin/services/restart-all` | POST | Restart all core services |
| `/api/gremlin/inject` | POST | Inject chaos into a service |
| `/api/gremlin/active` | GET | List active chaos faults |
| `/api/gremlin/revert/:faultId` | POST | Revert a specific fault |
| `/api/gremlin/revert-all` | POST | Revert all active faults |
| `/api/feature_flag` | GET/POST | Read/set feature flags |
| `/api/nemesis/*` | POST | Nemesis AI agent endpoints |
| `/api/fixit/*` | POST | Fix-It AI agent endpoints |
| `/api/librarian/*` | GET/POST | Librarian memory endpoints |
| `/api/librarian/analyze` | POST | Ollama-powered history analysis (Librarian Dashboard) |
| `/api/ai-generate/github` | POST | AI journey generation via GitHub Models |
| `/api/ai-generate/models` | GET | Available AI models list |
| `/api/ai-dashboard/*` | POST | AI-generated DQL dashboard deployment |
| `/api/pdf/*` | POST | PDF export of dashboards |
| `/api/mcp/*` | Various | MCP (Model Context Protocol) server endpoints |
| `/api/autonomous/*` | POST | Autonomous agent orchestration |
| `/api/workflow-webhook/*` | POST | Dynatrace workflow webhook receiver |
| `/api/business-flow/*` | GET/POST | Business flow configuration |
| `/api/dt-proxy/*` | GET | Proxy to Dynatrace APIs |

</details>

---

<details>
<summary><h2>Demonstrator UI Pages (AppEngine)</h2></summary>

The Dynatrace AppEngine app has 8 routes:

| Page | Route | Purpose |
|------|-------|---------|
| **Home** | `/` | Welcome page with two pathways (AI-powered / Manual), Customer Details, Journey Builder, Active Journeys, Nemesis Chaos modal |
| **Services** | `/services` | Live service dashboard with start/stop controls per company (accessible via direct URL) |
| **Chaos Control** | `/chaos` | Select a service, pick a chaos type, inject — with live active faults list |
| **Fix-It Agent** | `/fixit` | Trigger automated diagnosis and remediation |
| **Demonstrator Dashboards** | `/demonstrator-dashboards` | DQL-powered dashboard presets (Security, DI, Infra, etc.) + Librarian modal overlay for AI-driven incident analysis |
| **Settings** | `/settings` | Configure server IP, API tokens, EdgeConnect credentials |
| **Demo Guide** | `/demo-guide` | Interactive walkthrough paths for demos (Quick Start, Chaos & Fix-It, Traces, Platform, LiveDebugger) |
| **Solutions** | `/solutions` | 55+ industry verticals with Dynatrace capability mapping, clickable demo journeys |

> **Note:** The Home page has two separate pathways from the Welcome screen:
> - **AI Pathway** (requires GitHub PAT): Welcome → Customer Details → Generate with AI (automated pipeline with journey picker)
> - **Manual Pathway**: Welcome → Customer Details → Generate Prompts (copy/paste to external AI)
>
> The AI pathway card is greyed out if no GitHub PAT is configured. Clicking it opens Settings → Copilot tab. Chaos control is also accessible via the Nemesis modal on the Home page. Active Journeys shows running services and their status.

> 📸 **Screenshot: Chaos Control Page** — *The Demonstrator UI Chaos Control page showing: the service selector dropdown with a healthcare service selected, the chaos type picker (enable_errors, slow_responses, etc.), the intensity slider, and below it the "Active Faults" list showing one or two injected faults with their target service, type, and a "Revert" button.*

### Home Page Flow

```
Welcome Tab (Two Pathways)
     │
     ├── AI Pathway (GitHub Models — requires GitHub PAT)
     │   └── Customer Details → Generate with AI
     │       ├── Automated pipeline: C-Suite prompt → Journey extraction
     │       ├── Journey Picker Modal (select from AI-suggested journeys)
     │       ├── Journey-specific prompt generation → AI completion
     │       ├── Auto-parse response → populate config → launch simulation
     │       └── 🔍 "View AI Prompts in Dynatrace" link (AI Observability)
     │
     ├── Manual Pathway (no AI required)
     │   └── Customer Details → Generate Prompts
     │       ├── Copy generated prompts to external AI (ChatGPT, etc.)
     │       ├── Paste AI response back → parse → populate config
     │       └── Launch simulation
     │
     ├── Template Library sidebar (left panel)
     │   ├── 110+ pre-built industry templates (55+ verticals)
     │   ├── Search/filter by industry
     │   ├── Click to load → auto-populates all fields
     │   ├── Export/Import configs (JSON)
     │   └── Save custom configs
     │
     └── Get Started checklist (persisted to DT settings)
         ├── Auto-detects EdgeConnect, OneAgent, OpenPipeline status
         ├── One-click Deploy buttons for each DT config
         └── Progress tracked across sessions
```

</details>

---

<details>
<summary><h2>Persistence</h2></summary>

| Store | Contents | Backup requirement |
|---|---|---|
| PostgreSQL `bizobs_production` | Journey definitions, desired load state, runs, leases, checkpoints | Back up the production database; legacy `.journey-loads.json` is not its source of truth |
| Controller state volume at `/app/state` | Runtime credentials and chaos state | Private backup of `bizobs-local-controller-state` |
| Controller memory/data volumes | Librarian history and field configuration | Back up `bizobs-local-controller-memory` and `bizobs-local-controller-data` |
| Publisher volume at `/app/state` | Durable event outbox | Back up `bizobs-local-production-events` consistently with the runtime |
| Host `.canary-secrets/` | Compose environment, worker/database secrets, ingest endpoint/token, migration record | Permission-restricted local backup; never commit or print secrets |
| Repository configuration and migration snapshots | Templates, dashboards, preserved old-host files | Keep code/configuration and private migration backups separately |

Normal container recreation preserves these stores. Deleting Docker volumes or running a legacy uninstall is not a safe reset procedure. Follow the [capacity and recovery runbook](CONTAINERIZATION.md) for the current verified scope; full disaster-recovery restore remains a separate validation gate.

</details>

---

<details>
<summary><h2>Troubleshooting</h2></summary>

| Symptom | Cause | Fix |
|---------|-------|-----|
| **"Cannot reach X.X.X.X:8080"** on Config tab | You're using the **public** Elastic IP | Change to your **private IP** (`hostname -I \| awk '{print $1}'`). AWS doesn't support NAT hairpin — see [Deployment](#deployment) |
| **EdgeConnect shows offline** | OAuth credentials or EdgeConnect name mismatch | Check `docker logs edgeconnect-bizobs`; the EdgeConnect name must match Dynatrace. Re-run `./bizobs install` only if this host has not completed migration. |
| **Test connection fails but EdgeConnect is green** | Server not running, or host pattern not registered | 1) Verify server: `curl http://localhost:8080/api/health` 2) Wait 15s and retry (propagation delay) 3) Ensure private IP is the host pattern |
| **No logical services in Dynatrace** | Journey not executed or worker OTLP export unavailable | Run a journey, check `./bizobs status`, then inspect `./bizobs logs collector` and worker logs. Pooled trace export does not require OneAgent. |
| **Only the first services are detected** | Execution fails before later steps, even though inventory lists the full definition | Inspect the failed step and active semantic faults. Run a healthy baseline first; do not force rejected transactions to pass. Step-targeted faults must fail only at `semanticFaultStepName`. |
| **Primary tags missing** | Old worker image, missing journey metadata, or tenant service mapping | Update workers, execute the journey, and inspect fresh logical-service span resource attributes. See the primary-tag section below. |
| **Demonstrator UI shows "Connection failed"** | Server IP not configured or EdgeConnect not tunneling | Settings → Config tab → set private IP + Test. Settings → EdgeConnect tab → verify green |
| **Chaos injection sends 200+ events** | `entitySelector` too broad (old bug) | Fixed in v2.9.10+ — now scoped to target service name |
| **All journeys stall: many skipped ticks, runs `uncertain` or `cancelled`, event-publisher slow or unhealthy** | The publisher's capacity check rescanned the whole outbox for every event (about 13 s on a 200 MB outbox), blocking its single thread | Fixed in `workers/telemetry/event-store.mjs` (in-memory counters). Rebuild and recreate it: `./bizobs update`. Check with `./bizobs logs event-publisher`. |
| **event-publisher shows `unhealthy` but journeys run** | Older versions reported unhealthy forever after any permanent delivery failure | Health now only reflects failures in the last 15 minutes. Older ones appear in `/health` counts and are dropped after 7 days. |
| **Agentic steps fail** | Missing model files, model timeout, or valid business rejection | Use `./bizobs doctor`, `./bizobs logs model`, and `./bizobs logs agentic-worker`. The model container is internal; its port is not exposed on the host. |
| **Agentic steps return HTTP 502** | Event publisher rejected the step event (older publisher accepted only trace flags `00`/`01`) or the worker lost the model | `./bizobs logs agentic-worker` now shows the traceback and the publisher's reply. Rebuild with `./bizobs update`. |
| **Install fails: "Trace-ingest permission check failed: HTTP 400"** | Older `prepare-canary-telemetry.js` produced `//api/v2/otlp` for a tenant URL without a path | Update the checkout; if the token itself is rejected the status is 401/403, not 400. |
| **A migration stopped part-way** | Failed check or rolled-back cutover | Run `./bizobs deploy` again; it resumes, and retries once after a rollback. Output is in `~/.local/state/bizobs/migration-*.log`. |
| **Disk fills up on a legacy host** | OneAgent writes one log per spawned Node process under `/var/log/dynatrace/oneagent/nodejs` | UPGRADE.md, Housekeeping. Pooled deployments no longer spawn per-step processes. |
| **AI generation fails** | GitHub PAT not configured or expired | Configure in Demonstrator UI → Settings → Copilot tab. Ensure PAT has access to GitHub Models |
| **`./bizobs ui` fails** | Missing deploy OAuth scope or unchanged AppEngine version | Add `app-engine:apps:install` and `app-engine:apps:run`; increment `app.version`, then retry from the repository root. |
| **Settings won't save (400 error)** | Sprint environment app-settings API limitation | App falls back to localStorage automatically — safe to ignore |
| **`api_endpoint_host` rejected** | Using tenant URL instead of AppEngine URL | Use `YOUR_TENANT.sprint.apps.dynatracelabs.com` (with `.apps.`), not `YOUR_TENANT.sprint.dynatracelabs.com` |

</details>

---

<details>
<summary><h2>Recovery and Removal</h2></summary>

For routine changes use `./bizobs update` or `./bizobs upgrade`, not uninstall/reinstall. If the controller is unavailable, inspect `./bizobs status` and `./bizobs logs`, then use `./bizobs restart controller`. Install refuses to restage an existing production configuration.

`./bizobs rollback` is only for a migrated host with its preserved legacy service and migration record. It stops pooled journey owners before restoring the old host backend. Do not start the old systemd unit yourself.

The legacy `uninstall.sh` does not provide a verified removal/restore workflow for the pooled runtime. Full removal is destructive: first back up the database, persistent volumes, credentials, and migration records and agree which data to retain. Never delete volumes as a routine fix.

</details>

---

<details>
<summary><h2>Log Housekeeping</h2></summary>

The Demonstrator includes automatic log rotation to prevent disk fills.

Production container logs are size-limited by Compose. Use `./bizobs logs [SERVICE]`. The commands below apply only to legacy host/bootstrap logs, not the container event outbox or database.

### Manual cleanup

```bash
sudo bash scripts/log-cleanup.sh
```

### Install daily cron (runs at 3 AM)

```bash
sudo bash scripts/log-cleanup.sh --install
```

### Remove the cron job

```bash
sudo bash scripts/log-cleanup.sh --uninstall
```

### What it cleans

| Target | Action |
|--------|--------|
| `logs/server.log` | Rotated when >50MB, keeps 3 compressed backups |
| Root `server.log` | Removed (legacy path, should not exist) |
| `dist/logs/agents.log` | Truncated when >50MB |
| `~/.npm/_logs/` | Debug logs older than 7 days deleted |

The script does not clean `/var/log/dynatrace/oneagent/nodejs`. On a host that ran the legacy backend this directory can reach tens of GB; use the command in [UPGRADE.md](UPGRADE.md#5-housekeeping).

</details>

---

<details>
<summary><h2>Updating</h2></summary>

Follow [UPGRADE.md](UPGRADE.md). In short:

```bash
git status --short              # must be clean for upgrade
./bizobs upgrade                # fast-forward Internal main, then rebuild and restart
./bizobs ui                     # only after bumping app.version in app.config.json
./bizobs status                 # verify: durable true, no errors, all containers healthy
```

Use `./bizobs update` to rebuild without pulling. Hosts still on the legacy per-step backend must first migrate (UPGRADE.md, Path A). The historical `update.sh` and `scripts/update-any-machine.sh` commands are not supported for the pooled deployment.

</details>

---

<details>
<summary><h2>Tech Stack Summary</h2></summary>

| Layer | Technology |
|-------|-----------|
| Server Runtime | Node.js v22+ (ESM), Express.js 4, Socket.IO 4 |
| AI Generation | GitHub Models API (GPT-4.1, Claude Sonnet 4, o4-mini) via server-side proxy |
| AI Agents | TypeScript → compiled to `dist/`, LLM via Ollama (llama3.2:1b) with rule-based fallbacks |
| AppEngine UI | React 18, Dynatrace Strato components, TypeScript |
| Observability | Dynatrace OneAgent + OpenTelemetry SDK |
| Config-as-Code | Monaco v2 (Settings API deployment) |
| Tunnel | Dynatrace EdgeConnect |
| Auth | OAuth 2.0 (client_credentials), API Token |

</details>

---

<details>
<summary><h2>OpenTelemetry (OTel) in Worker Containers</h2></summary>

The shared worker containers emit telemetry with logical journey-step context, so Dynatrace can distinguish services without a permanent process per step. Worker telemetry is sent through the local OTLP collector to Dynatrace.

Manual steps use the Node OpenTelemetry SDK; agentic steps use the Python SDK and include linked model spans with `gen_ai.*` attributes. The collector forwards OTLP traces to Dynatrace. Business events are accepted by a separate durable publisher; they are not dependent on OneAgent capturing each step request.

### Primary Tags

Logical-step service resources export these fields in both execution modes:

| Resource attribute | Journey field |
|---|---|
| `primary_tags.company` | `companyName` |
| `primary_tags.journey_type` | `journeyType` |
| `primary_tags.domain` | `domain` |
| `primary_tags.industry` | `industryType` |

Normalization matches the legacy backend: lowercase, with each non-alphanumeric character replaced by `_`; missing fields become `unknown`. Provider caches include this metadata so edits are reflected on subsequent runs. The shared pool itself has no single customer identity.

Fresh manual and agentic spans were verified with all four attributes and new-service detection (`dt.smartscape.service`). Four scoped OpenPipeline primary Grail tag rules now extract the tags from `bizobs.primary.*`; a source-only probe confirmed actual extraction. Deploy/check them with `./bizobs tags` and `./bizobs tags --check` using the intended dtctl tenant and settings read/write permissions. Existing service-detection rules and span routing remain unchanged.

Detected service nodes require a separate enrichment path in this tenant. The production controller now performs that discovery and tag-only upsert automatically using the configured platform token, without host dtctl. It queries only executed BizObs spans, uses their actual service IDs, retries delayed discovery, and deduplicates unchanged updates. `/api/service-tags/status` reports last success, last error, and synced count. The upsert protocol submits only the four tags with `update_lifetime: false`; it does not manufacture IDs or overwrite names, security context, or relationships. Manual `./bizobs tags --sync` remains available for operator repair. An extraction-disabled probe demonstrated that generic node-extraction hashes differ from built-in service IDs; that probe and its routing were removed rather than creating duplicate nodes.

Generate Services uses durable registration without a synchronous trial run and prepares a healthy runtime baseline. Pasted semantic exception flags, step error flags, and enabled chaos directives are deactivated in a cloned definition; blueprint types and the original input are retained. Fault injection is an explicit later action. API callers that need one-off execution can set `registerOnly: false`; load-runner requests retain execution semantics. No failed execution is relabelled successful: the change happens to demo inputs before execution. Genuine model rejections and infrastructure failures remain visible.

### Trace and Service Flow

Scheduled runs have an exported scheduler CONSUMER root; one-off HTTP execution uses a SERVER entry span. Production enables `SCHEDULER_STEP_HANDOFFS=true`. The scheduler calls step 1 normally. For later steps it authorizes a `/v1/steps/dispatch` request on the preceding logical service, which makes a real HTTP POST to the next logical service endpoint. The previous service's tracer emits the outbound CLIENT span; the target SERVER span inherits it. The target response and trace context return to the scheduler for a durable checkpoint before the next handoff.

Both manual and agentic handoffs enforce adjacent identities from the full journey, matching run/step IDs, internal-only target URLs, bounded forwarding and execution concurrency, and deadlines. Forwarding does not re-execute the preceding business step. A downstream rejection stops the run; transport ambiguity remains uncertain rather than blindly replayed. Logical services still share bounded worker containers, not permanent per-step processes.

In the new service model, inspect `dt.smartscape.service`; classic `dt.entity.service` can be absent. Use `toString(trace.id)`, `toString(span.id)`, and `toString(span.parent_id)` to check the complete parent chain. The first five manual services should have HTTP outbound calls to the next step; the sixth has no next-step call. Agentic services may additionally call the model.

Automatic discovery joins scheduler or worker-owned CLIENT spans to worker SERVER spans by trace and parent IDs. It persists observed dynamic `calls` edges with detected SERVICE IDs, original timestamps and `update_lifetime: false`, never inventing edges from the definition. `/api/service-tags/status` reports `syncedCalls` and query/ingest errors. Direct step-to-step edges and scheduler control edges can both appear; historical time windows may include the older scheduler-only mode.

After rollout, finite three-step manual and two-step agentic executions completed in the tenant. Each trace had exactly one exported root, no missing parents, matched CLIENT-to-SERVER edges for every logical step, and all four primary-tag attributes. The Very Group finance journey subsequently verified all six logical services on one scheduled-run trace after establishing a healthy demo baseline. The runtime now respects semantic fault step targeting; enabled faults still reject the targeted step truthfully. Saved fault templates remain separate from that baseline. The Services UI rendering itself was not inspected.

</details>

---

<details>
<summary><h2>Additional Assets</h2></summary>

| File | Purpose |
|------|--------|
| `PARTNER-EVENT-TALK-TRACK-AND-DEMO.md` | 8-section partner event demo guide |
| `Business-Observability-Demonstrator-Partner-Event.pptx` | 16-slide, 16:9 partner presentation |
| `generate-partner-ppt.py` | Python script to regenerate the PowerPoint deck |
| `BUSINESS-GUIDE.md` | Business perspective and value proposition |

</details>

---

*For the business perspective and demo walkthrough, see [BUSINESS-GUIDE.md](BUSINESS-GUIDE.md).*
