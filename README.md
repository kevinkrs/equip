# Triage agent

Paste an Asana link or describe a task. The agent rates how hard the problem is and proposes the agent setup it deserves: who clarifies, who advises, who orchestrates, who does the heavy lifting, who tests and who reviews. The goal is the best quality for the fewest tokens in the shortest time, so a typo does not get the process a billing migration needs.

The Asana tasks are mock data in `src/lib/asana.ts`; no Asana account is called.

```mermaid
flowchart TD
    U([Asana link or task description]) --> F

    subgraph T [triage: one OpenTelemetry trace]
        F[fetch_asana_ticket<br/>tool: the task's name and description]
        S[assess_ticket<br/>deep agent, may search the web:<br/>risk and clarity 1 to 5, what a mistake could damage,<br/>work packages with complexity and dependencies]
        R{apply_ruleset v5<br/>tool: fixed rules, every decision records<br/>its rule, its reason and what would make it lighter}
        F --> S --> R
    end

    R --> P{Pattern}
    P -->|P1 one package| SOLO[Solo<br/>one agent]
    P -->|P2 packages depend on each other| PIPE[Pipeline<br/>one agent, in order]
    P -->|P3 packages are independent| PAR[Parallel<br/>orchestrator and subagents in waves]

    SOLO & PIPE & PAR --> X[Setup, stage by stage]
    X --> C[Clarify<br/>C1 standard tier: clarity 2 or less]
    C --> A[Advise<br/>A1 frontier tier: risk 4+, a complexity 5 package,<br/>or complexity 4 work across 3+ areas]
    A --> O[Orchestrate, parallel only<br/>O1 strong tier: risk 4+, 3+ subagents at once, or 2+ parallel waves<br/>O2 standard tier: otherwise]
    O --> W[Work<br/>S1 light tier: complexity 1 to 2<br/>S2 standard tier: complexity 3 to 4<br/>S3 strong tier: complexity 5]
    W --> TE[Test, never skipped<br/>T1 existing checks: risk and complexity 2 or less<br/>T2 new tests: otherwise<br/>T3 end-to-end run: risk 4+ or money, auth, personal data]
    TE --> V[Review<br/>V1 review loop: risk 4+<br/>V2 one review: otherwise<br/>V3 security review: money, auth, personal data]

    V --> OUT[Output: hardness 1 to 5 with its drivers,<br/>the setup as steps and agents, the decisions]
    OUT --> M[(orca.* attributes on the triage span<br/>hardness, pattern, setup, rules, advisor, orchestrator,<br/>workers per model, testers, reviewers, risk, clarity)]
    M --> D[Any OTLP backend<br/>Phoenix, Langfuse, LangSmith]
    B([Button: Setup was too light]) -->|feedback setup_too_light| LS[LangSmith]
```

The model only assesses. The setup always comes from the rules in `src/lib/agent.ts`, so a decision can never deviate from the ruleset, and the trace names every rule that fired.

## Run it from inside a project

The triage runs from inside the repository a ticket lands in, so it knows that codebase.

```
cd ~/code/my-project
bun ~/code/triage/src/cli.ts profile                 # build or refresh the project profile
bun ~/code/triage/src/cli.ts triage "<link or text>" # triage a ticket against this project
bun ~/code/triage/src/cli.ts triage "<link or text>" --out=setup.json # also write the setup to a file
```

- **The project profile** is a plain scan of the repository, no model call: stack, package manager, dependencies, areas with their file and test counts, test commands, and agent docs such as `AGENTS.md` or `CLAUDE.md`. It is stored in the project as `.triage/profile.json`, built on the first triage if missing, and meant to be committed so the team reuses it.
- **Settings** come from the `.env` in the project's directory. `TRIAGE_REPO` points at another directory if needed.
- **The web app** shows every triage on its canvas and can start one. A triage started on the canvas runs against the directory the dev server runs from, or `TRIAGE_REPO`. With `VITE_CONVEX_URL` set, each triage from the CLI also appears on the canvas.
- **Per work package,** the triage estimates the files it changes, the areas it likely touches, and the hours a developer would need. These are the signals the research finds best at predicting agent success. They are recorded and not used by the rules.

## Output

A triage prints, and with `--out` writes, one JSON document of schema `orca.setup/1.0`: the ticket, the project, the assessment, the hardness, the setup with its agents, the decisions and what the triage cost. The zod source is `src/lib/setup.ts`; `schema/orca-setup-1.json` is its JSON Schema, regenerated with `bun run schema`. Versioning: a minor version only adds optional fields, and readers ignore fields they don't know. Anything removed, renamed or made required is a new major version, and the executor refuses a major version it doesn't know.

## Configuration

Every setting is an environment variable, documented in `.env.example`. The `TRIAGE_*` settings are validated in `src/lib/config.ts`; a malformed value stops the app and names the variable. The provider, OpenTelemetry, LangSmith and Convex settings are read by the SDKs, the CLI and the app as they are.

| Setting | What it controls | Default |
|---|---|---|
| `TRIAGE_AGENT_MODEL` | The model that assesses a ticket, as `provider:model-name` | `anthropic:claude-sonnet-5` |
| `TRIAGE_HARNESS` | How the assessment runs: `deepagents` (Deep Agents harness, web search) or `model` (one plain call to any chat model) | `deepagents` |
| `TRIAGE_REPO` | The repository a ticket lands in | the working directory |
| `TRIAGE_TRACE_FILE` | A file that gets one JSON line per triage, for any log or tracing system | off |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Key and endpoint of the provider | the provider's own API |
| `TRIAGE_WEB_SEARCH`, `TRIAGE_WEB_SEARCH_MAX_USES` | Whether the triage may search the web, and how often per model call | `true`, `3` |
| `TRIAGE_MODEL_LIGHT`, `_STANDARD`, `_STRONG`, `_FRONTIER` | Which model each tier of the proposed setup stands for, as `provider:model-name` | `anthropic:claude-haiku-5-5`, `anthropic:claude-sonnet-5-5`, `anthropic:claude-opus-5-5`, `anthropic:claude-fable-5-2` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Where the triage sends its trace, over OTLP HTTP/protobuf. Tracing is off while neither is set | off |
| `OTEL_EXPORTER_OTLP_HEADERS` | Headers for the OTLP backend, e.g. its API key, as `key=value` pairs | none |
| `OTEL_SERVICE_NAME` | The service name on every span | `orca` |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Milliseconds one export may take, retries included. The CLI waits for the export before it exits, so this caps the wait when the backend is down; the web app does not wait | `10000` |
| `LANGSMITH_*` | The "Setup was too light" feedback: key, endpoint, workspace, agent and environment | none in code; `.env.example` suggests the EU endpoint, agent `test`, environment `local` |
| `VITE_CONVEX_URL` | Where the triaged tickets are stored | none; optional for the CLI, needed by the web app |

Rules pick a tier, not a model, so a team on another provider, or a mix of providers, only changes the tier settings. The web search is Anthropic's hosted tool and is switched off automatically when `TRIAGE_AGENT_MODEL` is not an `anthropic:` model.

### Two ways to run it

- **Local and tool-agnostic:** `TRIAGE_HARNESS=model` and, if wanted, `TRIAGE_TRACE_FILE=triage.jsonl`. The triage is one model call, and each result is a JSON line any tracing or logging system can ingest.
- **LangChain stack:** `TRIAGE_HARNESS=deepagents`. The assessment runs in the Deep Agents harness and can search the web.

Either way, with `OTEL_EXPORTER_OTLP_ENDPOINT` set the triage writes one OpenTelemetry trace: a span per step, and a span per model call and tool run with the OTel GenAI attributes (model, provider, tokens). Message content is never put on a span, since tickets can hold personal data. A local Phoenix needs no account: `docker run -p 6006:6006 -e PHOENIX_ENABLE_AUTH=false arizephoenix/phoenix:version-22.1.0` (Phoenix 22 turns authentication on by default), then `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006`.

LangChain's own LangSmith tracing is switched off at startup, so an old `.env` with `LANGSMITH_TRACING=true` or `LANGCHAIN_TRACING_V2=true` sends nothing to LangSmith. To trace to LangSmith, use its OTLP endpoint.

On the same ticket the plain call used 1,496 input tokens and the Deep Agents harness 7,130.

### Local inference

The triage runs on a local model through any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). The model must support tool calling.

```
TRIAGE_AGENT_MODEL=openai:qwen3.8:27b-mlx
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_API_KEY=local
```

## Research

`docs/research/triage-foundations.md` holds the published evidence the ruleset rests on, with a verdict per rule. The thresholds in the rules are first guesses and not measured.
