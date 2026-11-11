# Containerization Guide for BizObs

This is the capacity, migration-history, and recovery reference for the Business Observability Demonstrator. For normal deployment and operation, use the [README](README.md) and `./bizobs`; for upgrades and recovery use [UPGRADE.md](UPGRADE.md); do not execute historical canary commands on a migrated production host.

## Current Status

Production now uses checkpoint-authorized real HTTP handoffs between logical steps. The first five services of a six-step manual journey emit their own outbound CLIENT spans to the next service; the terminal step has no next-step call. Manual and agentic forwarding remains within shared worker containers. Trace parents, real HTTP URLs and direct calling edges were verified after rollout. The earlier capacity checkpoints below predate this transport change; the 100-journey sustained profile has not been re-certified with the added handoff requests.

**Status as of 2026-11-11.** This host was found running the legacy host backend again (42 per-step processes, 4.4 GB, 98% disk), and was migrated back to the pooled deployment with `scripts/local-container-cutover.sh activate`. Seven saved journeys were restored (six manual, one agentic), each with six steps and no errors, as 121 logical services. The legacy `bizobs-server.service` is stopped and disabled. The first cutover attempt rolled back by itself; the second verified. See [UPGRADE.md](UPGRADE.md) for the exact procedure, recovery steps and the three defects fixed on the way (telemetry URL, publisher trace flags, unlogged agentic 502s).

As of 2026-10-06, this host runs the pooled container deployment on port 8080. The cutover initially restored five journeys and 30 logical services; at the operator's request those runtime journeys were subsequently backed up and removed for fresh testing. The legacy systemd backend remains stopped and disabled. Earlier checkpoints describe what was true at that time, not pending operator tasks.

The scheduler and both workers now run the primary-tag and linked-trace fixes. Two finite verification executions (manual and agentic) left no background loads or journey definitions. Tenant queries verified one root per trace, no missing parent spans, dispatch CLIENT-to-SERVER edges, logical-step tag attributes, and new-service detection. Historical Dynatrace telemetry remains available; clearing local runtime journeys does not delete tenant history.

`./bizobs doctor` checks prerequisites. `./bizobs install` bootstraps the temporary host service when needed, builds the isolated preflight stack, and performs guarded migration. `./bizobs update` rebuilds the application from this checkout; `./bizobs upgrade` first fast-forwards a clean checkout. Clean-machine installation, agentic-heavy/overnight capacity, and full disaster recovery remain unverified.

## Legacy Host Scheduling Reference

The following file-based scheduling details apply to the old host backend. Current journey definitions and desired state live in PostgreSQL `bizobs_production`, and logical steps execute in shared pools. Consult `./bizobs status` for actual deployed pool limits; a legacy admission limit is not proof of supported throughput.

The load runner persists full definitions, execution modes, rates and optional expiry
times in `.journey-loads.json`. Graceful server shutdown preserves desired running
state; startup restores the loads. Explicit journey/company/all-stop actions remove
the matching desired loads. Back up this file together with `.service-state.json`.
Both files contain tenant-specific business data and must not be committed.

Loads are keyed by company, journey and execution mode. The default scheduler admits
up to 100 journeys, permits 16 concurrent manual executions and 2 agentic executions,
and keeps at most one queued iteration per journey. FIFO admission prevents starvation;
ticks arriving while a journey is queued or executing are counted as skipped, not
added to an unbounded backlog. Configured rate is a target, not guaranteed throughput.

`GET /api/loadrunner-service/status` reports running loads, in-flight and queued work,
skipped ticks, concurrency ceilings and estimated memory reservations. New loads
return HTTP 429 when either the journey limit or estimated worker memory budget is
exhausted. Manual rate is capped at 60/minute by default; agentic rate remains 1/minute.
These limits intentionally replace unrestricted admission and manual rate settings.

## Historical Migration Checkpoints

Historical status on 2026-10-05: production remained on the process-per-step
backend. The isolated controller and manual-worker canary are deployed; a synthetic
six-step journey completed through the opt-in `manual-pool` backend. Implement one
phase at a time and pass its gate before expanding the canary.

### Verified Canary Checkpoint

The canary is defined in [docker-compose.canary.yml](docker-compose.canary.yml).
Its controller is reachable only through `127.0.0.1:8088`. The manual worker has no
published port and stays on an internal network. The controller also has a separate
ingress network because Docker did not publish the requested loopback port while
it was attached exclusively to the internal network.

The worker initially exited because Compose bind-mounted a host-owned 0600 token
that UID 1000 could not read. The token now uses 0640 permissions within its private
0700 host directory. Both containers receive the token owner's group as an explicit
supplemental group. They remain non-root and the token is never printed or baked
into an image. From the repository root, supply that group when managing the stack:

```bash
export BIZOBS_CANARY_SECRET_GID=$(stat -c %g .canary-secrets/manual-worker-token)
docker compose -f docker-compose.canary.yml up -d --build --wait --wait-timeout 180
node --test --test-name-pattern='manual|worker|container' scripts/journey-lifecycle.test.js
```

Verified results: both containers healthy; synthetic six-step manual execution
returned success with all six steps completed and no background load started;
six focused regression tests passed. The manual worker has one execution process
plus Docker init, not one process per step. One post-test idle sample measured
about 42 MiB for the worker and 115 MiB for the controller. These are neither
steady-load measurements nor proof of savings with production tracing enabled.
Production still has its five Very Group loads; this canary did not migrate them.

This original functional checkpoint is superseded by the verified pooled-runtime
checkpoint below. Production still uses the legacy backend; no live journey was
silently switched to shared execution.

### Verified Pooled Runtime Checkpoint

The isolated Compose stack now has eight services: controller, manual worker,
agentic worker, Ollama model serving, OTLP collector, durable event publisher,
PostgreSQL and scheduler. Only the controller has a loopback-published port. The
model files are mounted read-only from the existing local store. Production Ollama
and the five live Very Group loads were not restarted or rebound.

Launch from the repository root:

```bash
node scripts/prepare-canary-telemetry.js
bash scripts/canary-compose.sh up -d --build --wait --wait-timeout 240
node --test scripts/journey-lifecycle.test.js
```

The wrapper derives the secret-file group and existing model directory; override
`BIZOBS_CANARY_MODEL_DIR` if model storage is elsewhere. Tenant token preparation
checks the verified OKU HTTPS endpoint and trace-ingest permission and prints no
token. The publisher and collector receive that token; workers do not receive
tenant credentials. The worker-to-publisher credential remains a private runtime
secret. Never commit or copy `.canary-secrets` into images.

Verified observability: a six-step pooled manual run reached OKU with logical
step service resources, one trace ID and linked SDK span parents. A deliberate
failed step exported exceptions and error status. Automatic controller tracing
is suppressed only around the adapter's explicitly managed step calls, and the
worker protects SDK trace headers from the legacy handler's synthetic headers.
The host may also inject native OneAgent spans; these are distinguished from the
logical pooled SDK spans. Physical process topology is not unchanged.

Business-event proof: six completed manual steps delivered six events with six
stable IDs, a shared trace reference, preserved request/response bodies and typed
GBP/42.5/boolean test fields. Native API audit events were not mistaken for step
events. The private publisher uses a bounded SQLite outbox with restart recovery,
24-hour delivered-ID retention, capped retries and failed-delivery health status.
Workers return failure if durable event acceptance fails. Delivery to Dynatrace is
at least once; consumers must deduplicate stable event IDs after ambiguous delivery.
Node's SQLite API is experimental and this publisher is a local canary component,
not an approved replicated multi-host outbox.

Real agentic proof: the same existing LangGraph prompt/parser/step executor ran
two steps through a shared non-root Python worker and real llama3.2:1b serving.
The run took about 42 seconds. OKU contains logical step spans, linked agent/model
spans, token attributes and two correlated business events. Prompt/response capture
follows the existing implementation; confirm the applicable data policy before
using real customer fields. Reported token counts are currently estimates.

Durability: complete definitions, rates, expiry and desired-state generations live
in PostgreSQL. Runs have exclusive leases, fencing tokens, trace context and per-step
checkpoints. Confirmed checkpoints can be handed to another owner during graceful
drain. Unknown network/model outcomes and expired leases are quarantined, not blindly
replayed. The SQS transactional-outbox adapter is available behind
`SCHEDULER_QUEUE_MODE=sqs` with `SQS_MANUAL_QUEUE_URL`, `SQS_AGENTIC_QUEUE_URL` and
`AWS_REGION`; its dispatch, visibility renewal and duplicate handling were tested
with a controlled broker plus real PostgreSQL, not against an AWS account.

The canary controller forwards its existing load API when `BIZOBS_SCHEDULER_URL`
is set. Host production has no such setting and retains local load scheduling.
Controller replacement retained a running desired load and one completed six-step
run. A subsequent intentional stop remained stopped after publisher, scheduler and
controller recreation. The publisher retained 614 delivered-event IDs; the cleaned
canary had zero desired loads, and production still had five. Failure, lease, stop
and duplicate-delivery checks use isolated database schemas and do not truncate
canary operational data.

### Real 100-Definition Capacity Proof

```bash
node scripts/canary-capacity.js
```

This command requires an idle durable canary, submits synthetic definitions only,
records sampled resources, and stops only its own submitted load IDs on completion
or failure. Reports are private and ignored under `logs/real-canary-capacity-*`.

Verified result: 100 distinct six-step definitions completed 100 real runs / 600
steps in approximately 121 seconds with no failed or uncertain runs and successful
cleanup. The exact tested mix was 99 manual journeys and one agentic journey using
the real model. It was one finite run per definition at a deliberately low schedule
rate, not a sustained 100-journey load or an overnight soak.

| Component | Sampled Peak in This Proof |
| --- | --- |
| Shared manual worker | 66 MiB |
| Shared agentic worker | 99 MiB |
| Model serving | 1662 MiB |
| Scheduler | 58 MiB |
| Event publisher | 116 MiB |
| PostgreSQL | 39 MiB |
| Collector | 44 MiB |

Do not extrapolate this result to 50/50 or agentic-heavy workloads at 1/minute per
journey. Model throughput remains the principal agentic sizing constraint. These
are sampled container metrics, not continuous high-water marks or a cloud cost
benchmark. The publisher is close to its current 128-MiB canary limit; measure and
right-size that component before sustained production use. Handler/tracer caches
are bounded and evict inactive/older entries instead of permanently exhausting
capacity after changing definitions.

Validation at this checkpoint: 23 Node lifecycle/worker tests passed, three isolated
Python worker tests passed, and three real PostgreSQL ownership/runtime/SQS-contract
tests passed. Manual worker and scheduler dependency audits reported no current
advisories. This is not a full controller-image or Python/transitive security audit;
the previously observed controller dependency advisories remain a release gate.

### Local Host Activation Checkpoint

The operator selected finishing on this host before AWS provisioning. This section
records the initial staged handoff; the subsequent successful activation is recorded
under Verified Local Production Cutover below. No AWS resources were needed or
created for this phase.

The ten-minute real local sustained profile passed after exposing and fixing a
model-response parsing defect: `result.output` could be a string rather than a
mapping. Valid text/list output is now preserved structurally; malformed pooled
JSON is rejected instead of being replaced with a fabricated success. Infrastructure
5xx outcomes are quarantined separately from business failures. The first failed
report remains retained under `logs/local-canary-soak-1791267088342`; the passing
report is under `logs/local-canary-soak-1791267953287`.

Passing profile: 99 six-step manual journeys at 0.5/minute each and one six-step
real agentic journey at 0.25/minute, over 600 seconds. Results were 495 completed
manual runs and two completed agentic runs, zero failed/uncertain runs and zero
skipped ticks. Cleanup succeeded. Sampled peaks were manual worker 83 MiB, agentic
worker 106 MiB, model 1702 MiB, scheduler 104 MiB, publisher 124 MiB, PostgreSQL
51 MiB and collector 50 MiB. The publisher now has 256 MiB memory allowance.
This profile is not proof of 50/50 or agentic-heavy 1/minute rates or overnight
operation; measured model capacity remains the limiting resource.

Pooled UI/chaos compatibility now includes logical inventory and company grouping
without invented PIDs/ports, existing service aliases for feature-flag targeting,
request-local semantic faults in Python, and real deterministic business exceptions.
Manual and real-model agentic targeted fault/recovery checks passed. Logical service
start/stop explicitly starts/stops its containing journey, not the shared worker;
the AppEngine controls say Start Journey / Stop Journey for those rows. This is an
intentional behaviour change versus independently killing a legacy step process.

The frontend/API compatibility bundle deployed to OKU as app version 1.0.78.
AppEngine build/deploy passed with a warning that the installed toolchain officially
supports Node 24 whereas this host uses Node 22. The controller runtime image now
uses the separately pinned backend-only manifest under `workers/controller` and
does not ship Strato/React frontend dependencies. That runtime audit reported zero
current advisories and its isolated non-root startup/health/shutdown probe passed.
The root/frontend vendor dependency advisories are not claimed fixed by this change.

Local backup restoration was proved non-destructively with
`node scripts/canary-backup-check.js`: 101 definitions, 101 run records, 101 dispatch
records and zero desired loads matched in a temporary restored database. Private
backup artifacts are ignored under `logs/canary-backup-*`.

Activation is staged using [docker-compose.local.yml](docker-compose.local.yml)
and [scripts/local-container-migration.js](scripts/local-container-migration.js).
The preparation command backs up original configuration, credentials, all complete
load definitions, service/chaos state, field repository and agent memory into a
private directory. It writes proposed runtime routing without modifying the host's
`.env` or active ownership. The production overlay uses separate state/event volumes
and a clean `bizobs_production` database, so test definitions do not clutter the UI.

From the repository root, the operator can run:

```bash
bash scripts/local-container-cutover.sh activate
```

This script refreshes and validates staging, seeds private volumes, then requires
local `sudo systemctl disable --now bizobs-server.service`. It replaces public port
8080 with the non-root container controller, enables persistent container restart
policies and imports the five saved full definitions/rates under one durable owner.
It verifies a fresh current-generation completion from every migrated load and
logical service inventory. The host's original files and private snapshots remain
available. Requested rates are preserved as targets, not new throughput guarantees.

If activation fails, the script stops the new owners before restoring the original
host service, reconciling their stopped run leases. Explicit rollback is:

```bash
bash scripts/local-container-cutover.sh rollback
```

Rollback does not delete private volumes or backups. Do not run activation with a
different model directory or newly changed load/configuration state without
restaging. Do not manually run both old and new load owners.

Readiness checks at staging: 25 Node regression tests, six isolated Python worker
tests, three real PostgreSQL/checkpoint/controlled-SQS tests, actual canary UI/chaos
checks, and production-overlay validation passed. Those checks were staging evidence
only; the later operator activation and post-cutover tenant verification are recorded
under Verified Local Production Cutover below.

### Operations and Remaining Release Gates

#### Verified Local Production Cutover (2026-10-06)

The corrected operator activation completed successfully. Public port 8080 now
belongs to the non-root container controller and its durable PostgreSQL scheduler.
The five Very Group loads and all 30 logical step services are present. Container
health and persistent `unless-stopped` policies were verified, with zero scheduler
failures, uncertain runs or unexpected execution failures at verification time.

OKU contains fresh production `manual-pool` events for all three manual journeys
and correlated `agentic-pool` events for BNPL and AI Pricing. AI Pricing retains
its intentionally configured stale-price failure. A valid BNPL credit rejection
remains rejected in counters/events; neither was relabelled as successful business
completion. The activation report verified four normal completions and one exact
configured business fault.

The legacy systemd unit is disabled with `MainPID=0`. Its retained `failed/timeout`
shutdown result is historical status, not an active duplicate load owner. Do not
start that unit while pooled production loads remain active. Use the guarded
rollback script to stop the pooled owners before restoring it.

After activation, use `./bizobs status`, `./bizobs logs`, and `./bizobs update`.
The CLI manages production with both `docker-compose.canary.yml` and
`docker-compose.local.yml` overlays and the existing secret/model-directory
variables. Do not run the isolated canary `up` command against this same project:
it would restore port 8088 and the test database configuration. For a controller-
only restart, `./bizobs restart controller` retains its
current production configuration and does not replace scheduler/model ownership.

The production publisher was healthy with 1,302 delivered events at the follow-up
check. Sampled controller/manual/agentic memory was approximately 180/68/92 MiB;
the separate model used about 2 GiB and remained CPU-bound. These samples verify
the five-load production handoff, not new agentic-heavy or sustained-rate capacity.
The earlier measured 99-manual/1-agentic profile and remaining capacity/security
limitations still apply. No AWS resources were created.

#### Activation Retry Correction (2026-10-06)

The first local activation rolled back after all three manual loads completed but
the two agentic loads failed at their first step. Rollback restored the enabled
host service and all five loads. Production volumes and failed-run evidence were
retained; the volume warnings were not the failure cause.

BNPL carried an inactive `chaosDirective` blueprint which the legacy Python resolver
incorrectly treated as an executed fault. Definition directives now require
`enabled: true`; targeted payload faults require explicit exception enablement.
AI Pricing's saved data deliberately enables `stale_price` on its first step. That
business scenario is preserved, not silently cleaned or declared healthy.

The activation checker now accepts only a matching explicitly configured business
fault at the configured step. Every unexpected current-generation failure and any
infrastructure uncertainty still causes rollback; later expected faults cannot
hide earlier unexpected outcomes. Structured fault provenance is persisted in runs.

`scripts/local-load-preflight.js` now replays labelled copies of the actual saved
definitions in the isolated 8088 canary before the privileged handoff. Its verified
result was four normal completions and AI Pricing's exact configured stale-price
fault, with successful cleanup. It uses private reports and does not start a second
production owner. The cutover command runs this preflight automatically before
stopping the old host service. Externally seeded production volumes are explicitly
marked external in the overlay.

Retry only after the restored host loads are confirmed and the canary preflight
passes. Use the same guarded activation command; do not disable rollback or remove
the saved fault markers to force a green result.

The subsequent BNPL preflight exposed two separate model-boundary outcomes: one
malformed model result caused HTTP 502, then a schema-valid credit rejection caused
HTTP 422. Pooled Ollama generation now uses the native JSON-schema `format` contract,
with `success`, `warning` and `error` all retained as allowed outcomes. Strict parsing
remains in place; invalid output is not converted to success.

Activation now distinguishes successful business completion, an exact configured
chaos fault, and a schema-validated real agentic model rejection. Model rejections
remain rejected in responses, events, traces and load counters. Only a typed worker
result with matching agentic identity, decision source, step name, result fields
and HTTP 422 can be treated as a verified executed decision. Generic validation
422s, HTTP 5xx, malformed output and uncertain execution still block activation.
This is an operational execution check, not a promise that the model approves every
credit application. Repeated real-definition preflight results must be confirmed
before asking the operator for another production handoff.

Post-repair repeatability proof completed on 2026-10-06: three uninterrupted real
saved-definition preflights passed under `logs/local-load-preflight-1791276004956`,
`logs/local-load-preflight-1791276219344` and `logs/local-load-preflight-1791276433348`.
Each verified the three manual journeys and full BNPL completion plus AI Pricing's
specifically configured stale-price fault, with successful scoped cleanup. No model
business rejections were needed for those three passes. Production remained on the
original host backend throughout. Regression checks passed 27 Node tests, eight
Python worker tests and three PostgreSQL/broker tests. Privileged production
activation was pending at that checkpoint; the completed cutover is recorded above.

Start/stop/status use the controller's existing `/api/loadrunner-service` endpoints.
The canary scheduler remains internal and requires the worker auth token. Its
`/v1/runs/resolve` endpoint accepts an explicit `cancel` for an uncertain run after
operators review whether an effect already happened; there is no blind replay
operation. Query and act on run IDs through approved internal tooling without
printing auth tokens or business payloads.

For non-destructive canary shutdown, use `bash scripts/canary-compose.sh stop`.
Do not use `down -v` or delete database/state volumes: those contain desired load
state, checkpoints and delivered-event IDs. Export and test PostgreSQL and outbox
backups before host migration. A process killed during an unconfirmed model call
can produce an uncertain run requiring reconciliation; a cancelled HTTP client
does not prove server-side model execution was cancelled.

Production rollback remains the current host backend. Before any actual journey
cutover, pause the selected legacy load, drain active work, preserve its full
definition and field-recovery provenance, start it under one new owner, and compare
the agreed trace/event/UI contract. Reverse those steps for rollback. Never enable
both owners for the same journey or roll 100 loads back to an undersized legacy host.
The UI's process/PID-based service inventory and all journey-level chaos controls
still need pooled-backend compatibility checks before live cutover.

AWS deployment is deferred by the operator's local-host selection; no AWS
CLI/profile/credentials/region are configured in this session. Future inputs are the authenticated local
AWS profile, target region/account, approved private VPC/subnets (or approval for
new infrastructure), permitted secret/IAM setup and a spend ceiling. Configure
credentials using SSO or approved local tooling; never paste keys into chat.
No EC2, ECS, RDS, SQS or ECR resources have been provisioned.

Remaining gates: real SQS/RDS and multi-host failure tests; agreed manual/agentic
mix and delivered-rate targets; agentic-heavy and sustained 100-journey soak with
queue-age/p95/headroom limits; end-to-end UI/service-topology acceptance; backup
restoration; full image/security checks; and measured total cloud/telemetry cost
per completed journey. Do not call the overall migration or production cutover
complete until these gates pass.

### Target and Constraints

Support up to 100 independently configured journeys across manual and agentic modes
without creating six permanent processes for every six-step journey. Size execution
pools for simultaneous work and model throughput, not the number of definitions.

Keep one application and UI, with independently deployable Node manual workers,
Python agentic workers and model serving. Preserve original definitions, additional
fields, customer profiles, step order, chaos controls, load settings, stop/start
semantics, business events and end-to-end traces. Do not silently replace agentic
execution with canned/manual results to meet capacity targets.

Use Docker Compose for local integration and isolated canaries. After validating
worker pooling, use ECS on EC2 for the initial AWS deployment; use ECR for images,
PostgreSQL/RDS for authoritative state and SQS for durable execution messages.
Benchmark Fargate later if its observability support and cost are suitable. Avoid
Kubernetes and application access to the Docker daemon in the first migration.

Target flow:

```text
UI -> control plane -> PostgreSQL definitions, schedules, checkpoints and outbox
                             |
                             v
                     manual / agentic SQS queues
                             |
                  +----------+----------+
                  v                     v
             Node worker pool     Python worker pool -> model endpoint
                  |                     |
                  +---- OTLP collector -+----> Dynatrace OKU
                  +---- business-event delivery ----> Dynatrace OKU
```

Full pooling changes physical service topology. Logical journey and step identity
must remain visible, but 600 independent step processes will not remain 600 physical
services. This is an explicit compatibility gate, not an assumed tracing feature.

### Current Gaps

- [docker-compose.yml](docker-compose.yml) runs the full app in one container; the
  controller still spawns processes. A Docker socket mount does not implement child
  containers or reduce runtime duplication. Broad capabilities must be removed.
- The Compose file mounts `.service-state.json` as a single file, incompatible with
  its atomic rename writes, and does not persist `.journey-loads.json`. Mount a
  state directory and make storage paths configurable before running a canary.
- [Dockerfile](Dockerfile) and [Dockerfile.child-service](Dockerfile.child-service)
  copy the whole repository and Node dependencies. There is no Python worker image.
  [.dockerignore](.dockerignore) does not exclude credentials, `.env`, recovered load
  definitions or local virtual environments. Never build/push these images as-is.
- Main images depend on prebuilt agent artifacts. Add reproducible multi-stage
  builds instead of relying on workstation-generated output; split worker dependency
  manifests so workers do not carry UI, dashboard and controller dependencies.
- [services/service-manager.js](services/service-manager.js) and
  [services/port-manager.js](services/port-manager.js) assume local processes/ports.
  Controller callbacks use localhost, which will not address another container.
- [services/runtime/dynamic-step-service.js](services/runtime/dynamic-step-service.js)
  has module-level feature-flag and journey state; pooling requires request isolation.
  [python-agent/langgraph_step_service.py](python-agent/langgraph_step_service.py)
  has process-wide service/journey/step identity and recursive step-port chaining.
- [otel.cjs](otel.cjs) exports OTLP, while manual capture can depend on OneAgent.
  [python-agent/langgraph_step_service.py](python-agent/langgraph_step_service.py)
  explicitly delivers business events. Replacing manual capture needs verified
  schema parity and exactly one designated event-delivery path.
- Health checks and `restart: unless-stopped` are not a full reconciler: Docker does
  not restart a container merely because its health status becomes unhealthy.

### Phase 0: Baseline and Observability Contract

Changes: none to live routing. Select one representative manual and one agentic
journey, freeze test definitions and capture current traces, event schemas, chaos
behaviour, process memory, CPU, step latency and model latency/token throughput.
Do not use mock executors to establish real engine capacity.

Agree required Dynatrace views: physical Smartscape service nodes versus logical
step spans, service-flow edges, AI Observability fields and dashboard DQL. Set the
desired rates, step counts, manual/agentic mix and acceptable queue delay. For example,
50 agentic journeys at 1/minute with six model-calling steps demand 300 model calls
per minute; pooled runtimes do not remove that inference cost.

Gate: reproducible baseline report, trace/event fixtures and an agreed topology
contract. Proposed savings target is at least 50% lower worker memory for the same
workload, without degrading agreed throughput or p95 latency. This is a target to
test, not a claimed result. Rollback: no deployment changes.

### Phase 0 Progress: Initial Capture

Initial read-only capture completed on 2026-10-05. The production workloads were
not restarted, rerouted or changed. This is initial evidence, not a completed
capacity certification or approval to change service topology.

Run the reproducible collector from the existing Linux/systemd host:

```bash
node scripts/container-baseline.js --duration 120 --interval 10 --telemetry --context oku
node --test --test-name-pattern=baseline scripts/journey-lifecycle.test.js
```

The collector currently targets the local `bizobs-server.service` controller,
Linux cgroup v2 and the local `ollama.service` model group. It must be adapted before
using it to benchmark a remote controller or container deployment. Use a much longer
window for stable agentic rates. `--telemetry` performs bounded read-only DQL queries;
it neither reconfigures Dynatrace nor generates additional journey load.

Generated reports, samples, telemetry fixtures and one frozen definition per mode
are saved under the ignored `logs/container-baseline-*` directory. Directories use
0700 and files 0600 permissions. The frozen definitions contain business data and
must remain private. Values recovered earlier from sampled requests remain labelled
as such; these fixtures do not recreate original field distributions.

The two-minute sample from 14:42-14:44 UTC measured:

| Measurement | Initial Result |
| --- | --- |
| Workload | 3 manual and 2 agentic journeys; 30 step processes |
| Manual delivered throughput | About 5 completions/minute per journey against a 10/minute target |
| Manual skipped ticks | 10 per journey in the two-minute window |
| Agentic completed runs | 0 in this short window; one AI Pricing load-runner timeout confirmed |
| App peak cgroup memory | 2962 MiB against 3000 MiB soft / 4000 MiB hard limits |
| App average CPU | 0.28 CPU cores, excluding model serving |
| Model peak cgroup memory | 3484 MiB |
| Model average CPU | 3.87 CPU cores; loaded llama3.2:1b reports no GPU memory |
| New memory-pressure / OOM events | 0 during capture; historical soft-limit events exist |
| Status API p95 latency | 78 ms; not an end-to-end journey latency measurement |

RSS summed across workers double-counts shared pages. The report includes PSS where
readable and uses cgroup usage for the deployment memory view. Do not convert the
short-window rate into a guaranteed capacity estimate. HTTP success counts are not
proof that every business step succeeded.

OKU fixtures contain 20 business-event categories and sampled manual and agentic
traces. Each inspected trace includes six distinct journey step services. Both
trace samples hit the 200-span limit, so unresolved parent links are not proof of
broken traces; retrieve complete traces before certifying parent/edge parity.
Trace IDs require `toString(trace.id)` for textual equality in these DQL queries.

Remaining Phase 0 gates: longer agentic/model latency and throughput measurement,
complete trace/parent validation, actual business-field schema parity, cloud cost
inputs and agreement on required physical versus logical step-service topology.
Keep the current distinct step-service topology as the default contract until an
alternative is explicitly accepted. These gaps block a worker-pool production
cutover, not safe image development on an isolated test port.

### Phase 1: Safe Images and Persistent State

Create lean controller, manual-worker and Python-worker image builds with pinned
dependencies, non-root users, explicit entrypoints, bounded logs, readiness/liveness
checks and SIGTERM draining. Test a glibc-based slim image against Dynatrace/native
dependencies before choosing Alpine for its size. Keep the same instrumentation
until compatibility is measured. Use a collector sidecar/service with bounded
buffers and approved OTLP credentials; do not duplicate SDK and OneAgent spans.

Exclude all secrets/runtime state from image contexts. Load secrets at runtime using
read-only secret mounts locally and Secrets Manager/task roles on AWS. Remove the
Docker socket, SYS_ADMIN and unnecessary capabilities; add capabilities only when
the documented instrumentation mechanism requires them. Separate internal networks
from UI/API ingress; expose no unauthenticated worker or model port publicly.

Add a configurable state directory, bind the directory rather than individual
atomic-write files, and persist model data separately. Replace localhost controller
callbacks with a configured controller URL. Initially test an isolated controller
container on a different port; do not stop the existing systemd service.

Gate: images build from a clean checkout; credential/artifact exclusion verified;
container recreation retains desired loads; controlled termination flushes state and
telemetry. No automatic takeover of live journeys. Rollback: remove canary containers;
leave the existing service and its state untouched.

### Phase 2: Execution Adapter and Manual Canary

Introduce one execution contract behind per-journey backend selection, defaulting
to the current process backend. Carry company, journey definition/version, mode,
run/step IDs, step payload, previous results, business fields, traceparent/tracestate,
deadline and cancellation token. Do not turn payload fields into global environment
variables. Add context-isolation tests for concurrent companies and identical step
names with different definitions or fault settings.

Extract manual step logic into request-scoped handlers hosted by a shared Node
worker. Cache immutable definitions by version, not mutable customer/run state.
Reuse HTTP/exporter connections, but isolate journey counters, flags and faults.
Keep worker endpoints fixed; retire per-step port allocation only for migrated
journeys. Maintain existing response/event contracts and truthful step failures.

Canary one manual journey, then five. Do not shadow event emission or start two load
owners. Gate: field/schema parity, expected deterministic outcomes, no cross-journey
state leakage, stop/drain behaviour and observed lower memory. Rollback: pause the
canary scheduler, drain/fence active runs and switch its backend to the process path.

### Phase 3: Tracing and Service Identity Gate

Verify full traces in OKU, not just exporter success: HTTP/queue parent propagation,
step ordering, error status, business-event correlation, AI spans and host/container
enrichment. Stable worker resource identity must be separated from request-specific
company/journey/step attributes. A span attribute named `service.name` is not proof
of an independently discovered Dynatrace service.

Try approved service-detection rules or bounded worker/service-family partitions
when the contract needs distinct service identities. If exact per-step physical
topology is mandatory and pooling cannot provide it, retain that mode on isolated
lightweight step containers and measure its separate cost/capacity ceiling. Do not
promise the same process-level topology and all pooling savings simultaneously.

Gate: inspect representative complete traces, physical/logical topology and existing
dashboards side by side. Test manual capture and explicit event delivery without
double ingestion. Rollback: revert the canary backend, not the instrumentation of
unmigrated journeys. This gate blocks broader pooling until the user-facing topology
choice is accepted.

### Phase 4: Agentic Worker Canary

Refactor the Python step runtime into a shared FastAPI/LangGraph worker with request-
scoped identity and execution state. Reuse model clients and immutable graph templates;
do not share mutable graph/run checkpoints between users or journey attempts.
Preserve deterministic fault injection, tool restrictions, prompts, previous-step
results, business-event fields and AI Observability attributes.

Move recursive localhost step chaining behind the execution adapter. Execute steps
in order with propagated context and persisted results; whether a step is local or
remote must not drop a trace parent. Keep model serving separate, with its own
concurrency/token budgets, deadlines and health checks. Cancelling a client request
must not be treated as proof that its server-side model work has stopped.

Canary one agentic journey, then five mixed-mode journeys. Gate: real model execution,
event/trace parity, bounded model concurrency, no contamination of manual workloads
and smaller measured memory footprint. Compare output structure and business rules,
not byte-identical nondeterministic model text. Rollback: drain/fence canary runs and
return their backend to the Python process path.

### Phase 5: Durable Multi-Worker Scheduling

Introduce a storage adapter and import complete definitions, modes, rates, expiry
and desired state from `.journey-loads.json` into PostgreSQL without losing fields.
Use a transactional outbox for schedule/checkpoint-to-queue transitions. The local
JSON backend remains for the legacy single-controller deployment, not as shared
multi-controller storage. Test backup restoration and migration/schema versions.

Dispatch through supported SQS clients, with distinct mode queues, bounded prefetch,
visibility renewal and dead-letter handling. Use database leases and fencing tokens
for schedule/run ownership; stale workers cannot advance a run after lease loss.
Queue delivery is at least once: persist stable execution/event IDs, attempt numbers
and step checkpoints. Guard model calls, event writes and external side effects
against retry duplication. Event ingestion may still be at least once; document and
apply consumer/dashboard deduplication rather than claiming exactly-once delivery.

Retain bounded FIFO fairness, one pending run per journey, per-mode admission and
tenant limits. Record missed/coalesced ticks explicitly. Stop actions persist desired
state before cancellation and drain; queue messages must recheck current desired
state/definition generation before executing. Replace UI process/PID assumptions
with journey-run and worker-heartbeat status, keeping legacy status for legacy backends.

Gate: worker/controller crash, duplicate delivery, lease expiry, queue outage, database
outage, model outage and explicit-stop/restart tests. No lost desired loads or duplicate
active owners. Rollback: pause scheduling, fence/drain queued work and export current
definitions/state to the legacy backend; never run both owners simultaneously.

### Phase 6: AWS Deployment and Capacity Ladder

Deploy the same validated images to ECR/ECS on EC2, with separate manual and agentic
services/capacity pools. Initially use one control-plane replica; expand only after
lease/fencing tests pass. Use private networking, authenticated service calls, least-
privilege IAM, managed queue/database storage and measured task CPU/memory budgets.
Keep model/GPU serving independently sized and outside the controller memory limit.

Scale by queue age and execution/model saturation as well as CPU/memory. Warm a
small minimum pool; scale idle workers down with graceful draining. Start with
On-Demand capacity; consider interruption-tolerant worker pools on Spot only after
retry/checkpoint tests pass. Do not put sole database/controller capacity on Spot.

Increase real journeys through 5, 10, 25, 50, 75 and 100. At each stage test manual-
heavy, mixed and agentic-heavy configurations; certify only the tested mix/rates.
Keep at least 25% memory/CPU headroom at steady state and demonstrate recovery under
the agreed burst. Add capacity or lower admitted rates if queue-age/latency targets
fail; do not silently coalesce work and report the requested rate as delivered.

Gate: agreed throughput and p95 latency, bounded queues, no OOM/restart churn, event
and trace parity, and an overnight 100-journey soak at the certified workload. Record
EC2/ECS, model/GPU, EBS, RDS, SQS, telemetry and network costs per completed journey.
Cost savings must be measured against the same successful workload and observation
period, not against mock runs or the earlier oversized host estimate.

Rollback: stop admission to the new pool, drain/fence, route selected journeys back
to the legacy pool within its measured capacity. A 4-GB legacy host is not a valid
fallback for 100 journeys; retain an appropriately sized rollback pool or stage the
rollback in capacity-limited batches.

### Phase 7: Incremental Cutover and Retirement

Move the current five Very Group journeys first, one at a time, retaining their
definitions and recovery provenance. Four recovered field sets contain sampled
values; do not claim original value distributions were recovered by this migration.
Expand only after the previous cohort meets the acceptance gates.

Keep versioned images, state backups, a documented rollback procedure and verified
alerts for queue age, lease loss, model saturation, worker health, missed load,
telemetry export and memory pressure. Remove broad process-kill operations and legacy
port/process management only once no live journey depends on them. Retire the
old Docker-per-step guidance and legacy company-level generator from the default path.

Gate: operator can start/stop one journey without affecting neighbours, restart the
control plane and replace workers without losing desired state, and recover using
the backup/runbook. Do not retire the legacy backend until the agreed rollback
window has closed.

### Execution Order and Definition of Done

The next implementation slice is Phase 0, then Phase 1 on an isolated port. No
whole-app rewrite or production cutover is part of this planning change. Each phase
should be a separately reviewable change with focused tests, canary results and a
rollback checklist. Estimate later phases after the two worker canaries establish
the tracing and state-isolation effort; fixed dates and guaranteed savings would
be premature before those gates.

Done means 100 real journeys at documented mix/rates pass the capacity/soak and
failure tests, required tracing/topology and event contracts remain intact, recovery
and intentional stop behaviour are correct, and measured cost per completed journey
is lower. Merely starting 100 definitions, passing mock tests or packaging today's
600 processes in containers does not satisfy this goal.
- No port binding conflicts (Docker handles networking)

## Resource Limits (Optional)

Add to docker-compose.yml services section:
```yaml
deploy:
  resources:
    limits:
      cpus: '2'
      memory: 2G
    reservations:
      cpus: '1'
      memory: 1G
```

## Troubleshooting

### Container won't start
```bash
docker-compose logs bizobs-main
```

### OneAgent not instrumenting
- Check host OneAgent is running: `systemctl status dynatrace-oneagent`
- Verify --cap-add=SYS_PTRACE in docker-compose.yml
- Check OneAgent logs: `/var/log/dynatrace/oneagent/agent/agent.log`

### Traces not appearing
- Verify DT_TAGS passed correctly: `docker inspect bizobs-main`
- Check W3C trace context propagation still works (unchanged)
- OneAgent metadata should auto-inject

## Next Steps

1. ✅ Create Dockerfile (done)
2. ✅ Create docker-compose.yml (done)
3. 🔲 Test main server in container (Phase 2)
4. 🔲 Refactor child service spawning (Phase 3)
5. 🔲 Performance testing & benchmarks
