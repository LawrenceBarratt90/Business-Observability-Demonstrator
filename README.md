# Dynatrace Business Observability Demonstrator

Generate realistic customer journeys and watch them in Dynatrace. Describe a checkout, loan application or patient visit; the app runs its steps, sends traces and business events to Dynatrace, and lets you show how a failure hits business KPIs.

The telemetry is real. Customers, transactions and money values are simulated. This is a demo and training tool, not a transaction processor.

## Concepts

| Term | Meaning |
|---|---|
| **Journey** | A business process of 6 steps (for example Cart → Payment → Dispatch) for a named company. |
| **Step / logical service** | Each step shows up in Dynatrace as its own service, with traces, business events and tags. It is a name, not a process of its own. |
| **Manual journey** | Steps run configured logic. Fast and predictable. |
| **Agentic journey** | Steps ask a local model (Ollama, `llama3.2:1b`) to decide. Slower, with model calls visible in traces. A model rejection counts as a genuine failed outcome. |
| **Worker pools** | One shared Node pool (manual) and one shared Python/LangGraph pool (agentic) execute every journey's steps. |
| **Scheduler** | Keeps each journey's rate and state in PostgreSQL, so journeys survive restarts. |
| **Controller** | The API on port 8080 that the Dynatrace app talks to through EdgeConnect. |
| **Chaos** | Inject a fault into one step, compare the impact, then revert it. Healthy is the starting state. |
| **AI agents** | Nemesis (chaos), Fix-It (remediation), Librarian (memory) and Dashboard (builds dashboards). |

```text
Dynatrace AppEngine UI
        | EdgeConnect
        v
  Controller :8080 ---- PostgreSQL (journeys, state)
        |                    |
        |              Scheduler ---- Node worker pool
        |                    \------- Python worker pool ---> Ollama
        +--- OTLP collector ---------------------------> Dynatrace
        +--- event publisher (business events) -------> Dynatrace
```

## Deploy

**You need:** a Linux host with Docker and Docker Compose 2.24.4+, Node.js 22.13+, Git, curl and `sudo`; a Dynatrace SaaS tenant with AppEngine and Grail; and Ollama with the model pulled (`ollama pull llama3.2:1b`). Plan for 8 vCPU and 32 GB RAM and at least 15 GB of free disk.

**Have ready:** a trace and event ingest token, EdgeConnect OAuth credentials, AppEngine deploy OAuth credentials, and a platform token (`dt0s16`) with `openpipeline:events.smartscape:ingest`, `storage:spans:read` and `storage:buckets:read`. The installer asks for them locally with hidden input. Never put them in Git, shell arguments or images.

```bash
git clone https://github.com/LawrenceBarratt90/Business-Observability-Demonstrator.git
cd Business-Observability-Demonstrator
chmod +x bizobs
./bizobs doctor      # checks the host, changes nothing
./bizobs install     # bootstrap, build, start the containers
./bizobs status      # confirm everything is healthy
```

Then open **Dynatrace → Apps → Business Observability Demonstrator**. Under **Settings → Config** enter the host's private IP, port `8080` and protocol `HTTP`, and press Test. Use the private IP, not a public one.

Run `./bizobs` as your normal user, not with `sudo`.

## Use it

1. Pick a template journey or generate one for your customer.
2. Choose manual or agentic and start it at a low rate.
3. Open the services, traces and business events in Dynatrace, or generate a business dashboard.
4. Inject a fault into one step, compare the impact, then revert it.
5. Stop the journey when you are done. The shared workers keep running.

## Operate

```bash
./bizobs status               # journeys, logical services, containers
./bizobs logs [service]       # controller and scheduler, or one component
./bizobs restart [service]    # recreate the controller or one component
./bizobs update               # back up the database, rebuild and restart from this checkout
./bizobs upgrade              # pull the latest main, then update
./bizobs backup               # save a database backup on demand
./bizobs ui                   # build and deploy the AppEngine UI (bump app.version first)
./bizobs rollback             # return to the previous host service (migrated hosts only)
```

Always use `./bizobs` for production. It selects the correct Compose files.

**Capacity:** up to 100 journeys, with 16 manual and 2 agentic executions at once. Agentic is limited by CPU model inference, so agentic journeys run about once a minute each. If the limit is reached, the API returns HTTP 429.

## Documentation

| Guide | Read it for |
|---|---|
| [UPGRADE.md](UPGRADE.md) | Moving a host to this version, updating it, rollback, recovery, housekeeping |
| [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md) | How it works, credentials, Dynatrace setup, troubleshooting |
| [CONTAINERIZATION.md](CONTAINERIZATION.md) | Capacity measurements and the history of the container migration |
| [BUSINESS-GUIDE.md](BUSINESS-GUIDE.md) | Use cases and the business story |
| [docs/REFERENCE.md](docs/REFERENCE.md) | Features, API routes, project structure and agent details |

## Security

Credentials live in `.canary-secrets/` (private directory) and `.dt-credentials.json` on the host, both ignored by Git. Do not commit backups, tenant configuration or generated runtime state. Run `./bizobs backup` before changes and keep backups private.
