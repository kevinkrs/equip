# Architecture

This document describes the triage agent as it exists today.

## What exists today

```mermaid
flowchart LR
    CLI[equip triage, equip plan<br/>src/cli.ts] --> TRIAGE[triage<br/>src/lib/agent.ts]
    TRIAGE --> FETCH[fetch_asana_ticket<br/>src/lib/asana.ts, Asana API]
    TRIAGE --> ASSESS[assess_ticket<br/>a model scores and splits the ticket]
    TRIAGE --> RULES[apply_ruleset<br/>fixed rules build the setup]
    CLI -->|saves the setup| DB[(.equip/setups in the main checkout,<br/>a subfolder per checkout, git-ignored<br/>fallback and older ones in ~/.equip/setups<br/>src/lib/home.ts)]
    DB -->|read by equip ui<br/>src/lib/ui-server.ts| UI[Canvas UI<br/>src/routes/index.tsx<br/>src/components]
    TRIAGE -.->|optional| OTLP[OTLP traces<br/>src/lib/tracing.ts]
    TRIAGE -.->|optional| FILE[JSON-lines trace file]
    CFG[src/lib/config.ts<br/>settings from the environment,<br/>then equip.config.json] --> TRIAGE
```

### Triage (Built)

A triage has four steps, each a span in the trace. It runs from inside the repository the ticket lands in, started by the CLI in `src/cli.ts` or by the `/equip` plugin in your session. It runs against the git root of the working directory, or `EQUIP_REPO`.

1. **`fetch_asana_ticket`** turns a link into the ticket's name and description. A real link is read through the Asana API with `ASANA_TOKEN`; five demo tasks resolve locally; plain text is passed through.
2. **`load_project_profile`** reads the project profile from `.equip/profile.json` in the repository, and builds it first if it is missing. The profile is a plain scan, no model call: stack, dependencies, areas with file and test counts, test commands and agent docs.
3. **`assess_ticket`** asks a model to assess the ticket against the profile. It returns risk and clarity from 1 to 5 with a reason each, what a mistake could damage, and the work packages with their area, complexity, dependencies, estimated files, likely paths and developer hours.
4. **`apply_ruleset`** turns the assessment into the setup. The model never chooses the setup; fixed rules in `src/lib/agent.ts` do, and every decision records its rule, its reason and what would make the setup lighter.

The rules produce one of two patterns:

| Pattern | When | Shape |
|---|---|---|
| Solo | One work package | One agent |
| Pipeline | Two or more packages | One agent works through them in dependency order |

The worker is on the light tier when risk and every package's complexity are 2 or lower, and on the standard tier otherwise. It runs typecheck, lint and the tests of the touched files itself, and adds tests for new behaviour. Around the work, the rules add stages only where they are needed: a clarify step for unclear tickets, and a review at risk 4 or higher (one standard-tier review at risk 4, a strong-tier review loop at risk 5). Money, auth or personal data add a security check to that review, not another agent.

Ruleset v7 adds one branch for complex tickets: the packages' `humanHours` add up to 30 or more across at least 2 areas (K-size; 16 in v7, raised in v7.1), or a package has complexity 4 or higher, `sensitive` includes money or auth, and risk is 4 or higher (K-risk). A complex ticket keeps the clarify step and the single worker, and adds three strong-tier agents in the `reviewer` role, each naming its packages: a `design` step before the work for the complexity-4 packages when money or auth is flagged (K1), a `review` step that replaces the risk-based review for the complexity-4 packages, or all packages on money, auth or personal data (K4; with no such package the risk-based review applies), and a `design-review` step for the frontend packages (K3). Any other ticket gets exactly the v6 setup.

### Output (Built)

The triage returns one JSON document of schema `equip.setup/1.0`, defined in zod in `src/lib/setup.ts` and validated before it is returned. `bun run schema` writes its JSON Schema to `schema/equip-setup-1.json`, and a test fails when the two drift.

- `schema`, and `ruleset`: the ruleset version that built the setup.
- `ticket`: its source, id and URL when it came from a tracker, title and text. `project`: the profiled project's name and the sha256 of its profile.
- `assessment`: the model's risk, clarity, what a mistake could damage, and the work packages with their ids.
- `hardness`: a score from 1 to 5 with its label, its drivers, and `lighter`: each driver at the score with its value now and the target that drops it one level. Hardness falls a level only when every listed driver reaches its target.
- `setup`: the pattern, a one-line summary, the number of waves, and the steps, each with its agents: a unique `id` (`work-2`), the `rule` that placed it, role, tier, the resolved `provider:model` ID, what it does, why it is there, and the ids of its work packages.
- `decisions`: every rule that fired, with its reason and what would make the setup lighter. `lighterIf` lists those hints once each, in order.
- `triage`: what the triage itself cost (model, harness, tokens, seconds), and `traceId`, the OpenTelemetry trace id (32 hex characters), when tracing was on.

Versioning: a minor version only adds optional fields, and readers ignore fields they don't know. Anything removed, renamed or made required is a new major version. The executor refuses a major version it doesn't know (`parseSetup`).

### Dashboard (Built)

A full-screen canvas with the chain of agents, a floating window with a switcher between the repo's saved setups, and a details view per agent explaining why it is there and what it does. It shows the proposed setup; it does not show progress. `equip ui` serves it as a single-page app from a `node:http` server on 127.0.0.1 (`src/lib/ui-server.ts`), which lists and reads the setup files and builds the handoff command. It refreshes the list every 3 s while the tab is visible.

### Configuration (Built)

The team settings live in `equip.config.json` at the repository root, committed; `schema/equip-config-1.json` is its JSON Schema. Each one can be overridden by an environment variable, documented in `.env.example`; precedence is env, then the file, then the built-in default. Keys and endpoints stay in `~/.equip/.env`, outside every repo; the shipped CLI runs on Node.js, which loads no `.env`, and the source runs with `bun --no-env-file`, so neither loads the `.env` of the folder it runs in. The `EQUIP_*` settings and the file are validated in `src/lib/config.ts`; the provider and OpenTelemetry settings are read by the SDKs and the CLI as they are.

- **The triage model** (`EQUIP_AGENT_MODEL`), as `provider:model-name`. Anthropic and OpenAI-compatible endpoints work out of the box, which includes local servers such as Ollama. Other LangChain providers need their package installed.
- **The harness** (`EQUIP_HARNESS`): the Deep Agents harness, or one plain model call.
- **The models behind each tier** (`EQUIP_MODEL_LIGHT`, `_STANDARD`, `_STRONG`, `_FRONTIER`), each as `provider:model-name`. Rules pick a tier, not a model, so a team can use any provider or a mix.
- **Web search** during triage, available with the Deep Agents harness on an Anthropic model.
- **Tracing:** OpenTelemetry to any OTLP backend (`OTEL_EXPORTER_OTLP_ENDPOINT`), a JSON-lines file, both or neither. `src/lib/tracing.ts` registers the exporter only when `src/lib/config.ts` turns OTLP on: an endpoint is set, and `equip.config.json` does not turn tracing off or pick the file exporter; the CLI flushes it after each triage. Model and tool spans follow the OTel GenAI semantic conventions v0.1.0 and carry no message content.

### Two ways to run it (Built)

| | Local and agnostic | LangChain stack |
|---|---|---|
| Harness | One plain model call | Deep Agents |
| Tracing | OTLP, JSON-lines file, or none | OTLP, JSON-lines file, or none |
| Web search | No | Yes, on Anthropic models |
| Input tokens for one ticket, measured | about 1,500 | about 7,100 |

## Scientific foundation

The rules rest on published research and vendor measurements, collected in `docs/research/triage-foundations.md` with a verdict per rule and the full source list. That research reviewed ruleset version 3; version 5 adopted its main suggestions: split only independent work, clarify unclear tickets first, and use the strongest model as an advisor that sees the whole ticket. Version 6 drops the advisor, the orchestrator, parallel work and the separate tester, because in benchmark pilot 2 a single standard-tier agent solved all 9 tasks without them. Version 7 adds the complex branch, whose thresholds come from a replay of the saved bench triages, not from a measured run; the table below still lists the evidence for those rules.

The research supports the ideas behind the rules. It does not support any specific threshold (the light tier at risk and complexity 2 or lower, one review at risk 4, a review loop at risk 5). Those are unmeasured guesses.

| Rule | Evidence | Verdict |
|---|---|---|
| One agent for one package | Anthropic recommends the simplest solution that works and a single session for quick, targeted changes ([Building effective agents](https://www.anthropic.com/engineering/building-effective-agents), [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)) | Supported |
| Dependent packages go to one agent in order; only independent packages run in parallel | Multi-agent systems use 3 to 10 times the tokens of a single agent, and work "should only be split when context can be truly isolated" ([Anthropic, 2026](https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them)). Agent teams gain 80.8% on decomposable tasks and lose 50.3% to 70.0% on sequential ones ([Kim et al., 2025](https://arxiv.org/abs/2512.08296)). Splitting causes conflicting implicit decisions ([Cognition, 2025](https://cognition.com/blog/dont-build-multi-agents)) | Supported |
| The strongest model advises on hard decisions and critiques the plan | Sonnet with an Opus advisor gained 2.7 points on SWE-bench Multilingual at 11.9% lower cost per task ([Anthropic, 2026](https://claude.com/blog/the-advisor-strategy)). A separate architect and editor raised o1-preview from 79.7% to 85.0% ([Aider, 2024](https://aider.chat/2024/09/26/architect.html)) | Supported as a pattern; no figure measures Fable in this role |
| Worker model by package complexity | Routing easy queries to cheaper models saves cost ([FrugalGPT](https://arxiv.org/abs/2305.05176), [RouteLLM](https://arxiv.org/abs/2406.18665), [Hybrid LLM](https://arxiv.org/abs/2404.14618)). Quality loss grows with the gap between the two models: 0.0 to 0.2% for a small gap, 10.3 to 13.8% for a large one (Hybrid LLM) | Direction supported. The papers use trained routers; none validates a model's own 1-to-5 rating |
| Clarify first when clarity is low | GPT-5 drops from 25.9% to 8.40% on SWE-Bench Pro when requirements are withheld ([Deng et al., 2025](https://arxiv.org/abs/2509.16941)). Asking clarifying questions improves underspecified tasks by up to 74% ([Ambig-SWE](https://arxiv.org/abs/2502.13069)) | Supported |
| An orchestrator for parallel work, stronger when risk or width is high | Coordinated agents amplify errors far less than uncoordinated ones ([Kim et al., 2025](https://arxiv.org/abs/2512.08296)); Anthropic's research system uses a stronger lead with cheaper subagents ([Anthropic, 2025](https://www.anthropic.com/engineering/multi-agent-research-system)) | The coordinator is supported; the tier thresholds are not |
| Review by a separate model, deeper when risk is high | A separate reviewer beats self-review ([Huang et al., 2023](https://arxiv.org/abs/2310.01798), [Kamoi et al., 2024](https://arxiv.org/abs/2406.01297)). Against: review beat simply using the stronger model in only 9 of 96 directions, at 2.6 to 2.8 times the cost ([Zhang and Shrestha, 2026](https://arxiv.org/abs/2610.15897)) | Partly supported |
| A test stage in every setup | Self-correction works with reliable external feedback ([Kamoi et al., 2024](https://arxiv.org/abs/2406.01297)); executable checks are that feedback | Follows the evidence; the three test levels are a design choice |

**What the research says is missing:**
- **Better difficulty signals.** How long a human would need ([METR](https://arxiv.org/abs/2503.14499)) and how many files a change touches ([SWE-Bench Pro](https://arxiv.org/abs/2509.16941)) predict agent success best. The assessment estimates both per work package. Ruleset v7 uses the hours for K-size; the file estimate is still unused.
- **Escalation on failure.** Routing research uses cascades that escalate to a stronger model when a check fails. The ruleset fixes the model up front.

**How far to trust it:**
- The figures were read through a fetch tool that summarises pages, so each quote should be checked at its source before it is cited publicly.
- Most routing papers test single questions, not agentic coding.
- Fast-moving vendor results were measured on models older than the ones this project targets.

## Known limits

- **The rule thresholds are guesses.** The research in `docs/research/triage-foundations.md` supports the ideas behind the rules, and no source supports the specific cut-offs.
- **The assessment varies between runs.** The model can split the same ticket into different work packages from one run to the next.
- **The triage sees the project profile, not the code.** Files and paths per package are estimates from the profile; the triage does not open files.
- **Local models on the plain harness are not reliable yet.** A local Qwen model completed a triage through the Deep Agents harness. On the plain harness its answer failed validation in the one run tried, and the cause is not yet diagnosed.
