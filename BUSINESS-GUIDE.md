# Business Observability Demonstrator

### Transform Customer Journeys Into Real-Time Business Intelligence

> Model a business journey, run simulated transactions, and see how step failures affect KPIs in Dynatrace.

---

Use the app to explain business observability with a process your audience recognises: checkout, loan approval, claims, patient care, or another journey. It produces real traces and business events from simulated activity, so you can explore the results in Dynatrace without connecting real customer systems.

---

## What Is the Business Observability Demonstrator?

The app turns a journey definition into ordered step executions, correlated telemetry, and business dashboards. Start from a template or describe a customer-specific process, then review the generated definition before running it. Use your own customer research to choose relevant steps and KPIs.

A demo can show:

- How the journey works end to end
- Which KPIs define success
- How technical performance and business outcomes connect
- Where value is created — or lost — in real time

Manual journeys use configured step logic; agentic journeys use a local model to make step decisions. Both run in shared worker pools and expose logical services for each step. AI-assisted journey generation is a separate feature: a generated journey can still run in manual mode.

Chaos and remediation controls support a recovery demonstration. Success depends on the configured fault, available integrations, and model response; remediation is not guaranteed. A valid model rejection remains a failed business outcome.

Financial values and customer profiles are simulated. This is a demonstration and training tool, not a production transaction processor or proof of real customer revenue impact.

**Pre-built industries:** Healthcare, Banking, Retail, Insurance, Telecom, Manufacturing, Automotive, Travel, Education, Energy, Government, Airlines, Logistics, Pharmaceuticals, Gaming, Media, Cybersecurity, Fashion, Food & Beverage, Real Estate, and many more.

**AI-generated journeys:** Don't see your customer's industry? Just describe their business process — the AI builds the full journey configuration, company profile, services, and KPIs tailored to their exact operations.

---

## Why It Matters

- **Shows value early.** Customers immediately see how Dynatrace aligns to their strategy — not just their infrastructure.
- **Bridges business and engineering.** The dashboard surfaces shared metrics that resonate across roles.
- **Tailored, not generic.** Every Demonstrator example is customised to real customer priorities.
- **Reusable.** Start with a template, tailor the steps and KPIs, and reuse the journey for workshops or training.
- **Inspectable.** Follow a transaction from its business event to its step trace and, for agentic execution, its model call.

| Challenge | What the Demonstrator Does |
|---|---|
| **Explaining value beyond IT** | Links step failures to simulated conversion, completion rates, and financial impact |
| **Engaging business stakeholders** | Models *their* actual customer journey, not a generic demo — a bank sees their loan origination flow, a hospital sees their patient intake |
| **Prototyping a business dashboard** | Generates representative traces and events without connecting production systems |
| **Scaling demos across teams** | 110+ ready-made templates plus AI-generated custom journeys — any SE or partner delivers the same polished story without building from scratch |
| **Bridging the gap between POC and production** | Shows customers exactly what Dynatrace looks like with their data shape, accelerating onboarding and time to value |

---

## Key Capabilities

### AI Agent Hub

The Agent Hub provides chaos, remediation, memory, and dashboard tools. Local AI features use Ollama (`llama3.2:1b`); check model and tenant connectivity before a demo.

| Agent | Role |
|-------|------|
| **Nemesis** (Chaos) | Injects realistic failures into services — elevated error rates, latency, cache misses — using per-service feature flags |
| **Fix-It** (Remediation) | Uses problem context and model-assisted diagnosis to attempt supported feature-flag remediation |
| **Librarian** (Memory) | Records every chaos injection, revert, diagnosis, and fix into a persistent vector + history store. Provides context for future incidents and powers the Librarian Dashboard |
| **Dashboard** (BI) | Generates and deploys DQL-powered Dynatrace Business Dashboards from natural language descriptions |

### Librarian Dashboard

An AI-powered operational memory panel accessible from the **Demonstrator Dashboards** page. Click the 📚 **Librarian** button to open a modal overlay that shows:

- **AI Summary** — Ollama analyses your full incident history and produces an SRE-style narrative
- **Stats Cards** — colour-coded counts by event type (chaos injected, reverted, fixes, failures)
- **AI Insights** — severity-tagged observations (critical / warning / info)
- **Detected Patterns** — recurring incident patterns with recommendations
- **Event Timeline** — scrollable, reverse-chronological log of all operational events

Falls back to raw-data analysis when Ollama is cold or unavailable.

### Demonstrator Dashboards

A DQL-powered dashboard page with pre-built dashboard presets (Security, Digital Intelligence, Infrastructure, and more). Each tile runs a live DQL query against your Dynatrace environment. 31 saved dashboard configurations are included.

### Solutions Gallery

A showcase of 55+ industry verticals across 11 categories, each with:
- Dynatrace capability mapping
- Pre-built demo journeys (click to load and run)
- Industry-specific KPIs, BizEvent schemas, and field definitions

### Partner Event Materials

Ready-made partner demo assets included in the repo:
- **Talk track** — 8-section partner event demo guide (`PARTNER-EVENT-TALK-TRACK-AND-DEMO.md`)
- **PowerPoint** — 16-slide, 16:9 widescreen presentation (`Business-Outcome-Engine-Partner-Event.pptx`)
- **PPT generator** — Python script to regenerate the deck (`generate-partner-ppt.py`)

---

## Pre-Sales

Model a prospect's journey and demonstrate how a checkout error or application rejection affects simulated business KPIs. Use a targeted fault and recovery to connect technical observations to a business conversation.

## Post-Sales

Use representative journeys during onboarding to agree event fields, KPIs, and dashboard layouts. Validate those designs against real systems separately; simulated results do not establish production detection, remediation, or ROI.

## Demoability & Internal Training

Use a repeatable template for SE and partner training. Have learners inspect a successful run, inject one targeted fault, explain its business impact, and verify recovery. For AI observability training, compare manual execution with an agentic journey's model calls and decisions.

---

## How Do I Get Started?

The UI runs inside Dynatrace; the controller and workers run on your Linux host. Installation time depends on model downloads, container builds, and tenant configuration.

**You'll need:**
- A Dynatrace SaaS tenant (Sprint or Live)
- A Linux host with systemd, sudo access, Docker Compose 2.24.4+, Node.js 22.13+/npm, and the `llama3.2:1b` model files
- Ingest and OAuth credentials entered locally during bootstrap

**Then:**
1. Follow the [README install steps](README.md): clone the Internal repository, run `./bizobs doctor`, then `./bizobs install`.
2. Open the app in Dynatrace and test its connection to the host's private IP on port 8080.
3. Choose a template, review its metadata/KPIs, and start a low-rate journey.
4. Inspect fresh traces and business events, inject and revert a targeted fault, then stop the journey.

For full setup instructions, see the [Technical Guide](TECHNICAL-GUIDE.md).

---

## Industry Coverage

110+ pre-built templates across 55+ industry verticals in 11 categories — plus AI-generated journeys for any customer not covered below:

| Category | Verticals |
|----------|-----------|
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
| **AI-Generated** | Describe any customer journey in plain language — the AI builds a complete configuration with company profile, services, journey steps, and industry-specific KPIs |

Each vertical includes 2 pre-built demo journeys tailored to that industry's business processes.

---

## FAQ

**Is this real data?**
The telemetry is real, but the customers, transactions, and business values are simulated. Its schema is configurable and should be validated against your actual systems before reuse.

**Can I tailor it to a specific customer?**
Absolutely. Describe any customer's journey in plain language and the AI builds the full configuration. The demo mirrors *their* business, not a generic example.

**Does it require Dynatrace?**
Yes. It's built natively on Dynatrace SaaS (Grail, DPS, and Dynatrace Intelligence).

**How long does setup take?**
It varies with model downloads, image builds, and tenant permissions. The existing-host migration has been verified; a clean-machine end-to-end install remains unverified.

**Can I use it for customer demos?**
That's exactly what it's built for.

**What about partners on Dynatrace Managed (no Grail)?**
The partner event materials are designed to show the value of business observability concepts, even for audiences primarily on Managed. The live demo itself requires a SaaS tenant with Grail.

---

*[Quick Start](README.md) · [Technical Guide](TECHNICAL-GUIDE.md) · [Internal Repository](https://github.com/LawrenceBarratt90/Business-Observability-Demonstrator-Internal)*
