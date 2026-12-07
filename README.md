# Triage agent

Paste an Asana link or describe a task. The agent rates how hard the problem is and proposes the agent setup it deserves: who clarifies, which model does the work, and who reviews. The goal is the best quality for the fewest tokens in the shortest time, so a typo does not get the process a billing migration needs.

An Asana link is read through the Asana API with your personal access token in `ASANA_TOKEN`. Five sample tasks are built in (`src/lib/asana.ts`) and need no token.

```mermaid
flowchart TD
    U([Asana link or task description]) --> F

    subgraph T [triage: one OpenTelemetry trace]
        F[fetch_asana_ticket<br/>tool: the task's name and description]
        S[assess_ticket<br/>deep agent, may search the web:<br/>risk and clarity 1 to 5, what a mistake could damage,<br/>work packages with complexity and dependencies]
        R{apply_ruleset v7.1<br/>tool: fixed rules, every decision records<br/>its rule, its reason and what would make it lighter}
        F --> S --> R
    end

    R --> P{Pattern}
    P -->|P1 one package| SOLO[Solo<br/>one agent]
    P -->|P2 more packages| PIPE[Pipeline<br/>one agent, in dependency order]

    SOLO & PIPE --> X[Setup, stage by stage]
    X --> C[Clarify<br/>C1 standard tier: clarity 2 or less]
    C --> W[Work, one worker that also runs typecheck, lint<br/>and the touched tests, and adds tests for new behaviour<br/>S1 light tier: risk 2 or less and every package complexity 2 or less<br/>S2 standard tier: otherwise]
    W --> V[Review, risk 4+ only<br/>V2 one standard-tier review: risk 4<br/>V1 strong-tier review loop: risk 5<br/>money, auth or personal data add a security check to that review]
    X --> K[Complex ticket only: 30+ h across 2+ areas,<br/>or complexity 4+ on money or auth at risk 4+<br/>K1 strong design stop before the work: complexity 4+ on money or auth<br/>K4 strong review instead of V1/V2: complexity 4+, or all on money, auth or personal data<br/>K3 strong design review: frontend packages]

    V --> OUT[Output: hardness 1 to 5 with its drivers,<br/>the setup as steps and agents, the decisions]
    OUT --> M[(orca.* attributes on the triage span<br/>hardness, pattern, setup, rules,<br/>workers per model, reviewers, risk, clarity)]
    M --> D[Any OTLP backend<br/>Phoenix, Langfuse, LangSmith]
```

The model only assesses. The setup always comes from the rules in `src/lib/agent.ts`, so a decision can never deviate from the ruleset, and the trace names every rule that fired.

## Run it from inside a project

The triage runs from inside the repository a ticket lands in, so it knows that codebase. `bun link` in a clone of this repo gives an `orca` command (`bun unlink` removes it); `bun --no-env-file <clone>/src/cli.ts` works the same without it. Orca never reads the `.env` of the folder it runs in, so a project's own keys are never billed by Orca. The `orca` command's shebang, `#!/usr/bin/env -S bun --no-env-file`, needs macOS or GNU coreutils 8.30 or newer; elsewhere, run `bun --no-env-file <clone>/src/cli.ts`.

**Upgrading:** Orca no longer reads a project's `.env`. Move your keys and `ORCA_*` settings from it to `~/.orca/.env`, then run `chmod 600 ~/.orca/.env`. A `$VAR` reference in that file is no longer expanded: write the value itself.

```
cd ~/code/my-project
orca init                                    # set up orca.config.json and ~/.orca/.env, step by step
orca profile                                 # build or refresh the project profile
orca triage "<link or text>"                 # triage a ticket against this project
orca triage "<link or text>" --out=setup.json # also write a copy of the setup to a file
orca triage "<link or text>" --handoff       # print the claude command that runs the setup in your own session
orca prompt                                  # the /orca skill: triage instructions, profile and schema for your session
orca plan - < assessment.json                # the /orca skill: check the session's assessment, apply the ruleset, save, print the plan
orca run                                     # run the newest setup's agents; the record goes to ~/.orca/runs
orca run checkout                            # run the saved setup whose file name contains "checkout"
orca ui                                      # show this repo's saved setups in the browser
```

- **Every triage keeps its setup** in `~/.orca/setups/<repo name>-<hash of its path>/<time>-<title>.json`, outside the repo. Its last two stderr lines name the file and the next step: `orca run`, or, with `--handoff`, running the printed command. Stdout stays the setup JSON. `--out` writes an extra copy and creates missing folders.
- **`orca triage --handoff`** prints, instead of the setup JSON, one command for your own interactive Claude Code session: `claude --model <lead> --agents '<json>' '<prompt>'`. The lead is the setup's orchestrator, or its one worker. Every other agent (workers under an orchestrator, the reviewer) is an `--agents` entry with its model and tools from the setup, which Claude Code enforces. The prompt holds the packages, the rule that each is done when it meets the repo's definition of done in AGENTS.md or CLAUDE.md, or else when its tests pass and typecheck and lint are clean, the scope rule, the worker order under an orchestrator, the review rule (at most 2 rounds), and, for an unclear ticket, the rule to ask its open questions first and wait for your answers. The ticket comes last, as data. Unlike `orca run`, it runs with your own settings and permission prompts, and nothing is recorded. A setup with a design stop or a design review (ruleset v7, complex tickets) gets no command, here or in `orca ui`: run it with `/orca`.
- **The `/orca` Claude Code plugin** (in `plugin/`, local only) runs the whole path inside your Claude Code session, with no model key. It needs this clone with `bun link` run in it, so `orca` is on your PATH. Install it once with `claude plugin marketplace add <this clone>` and `claude plugin install orca@orca-local`. The plugin loads in place from this clone, so after a `git pull` a new Claude Code session or `/reload-plugins` picks up the change; nothing needs updating. To try it without installing, start `claude --plugin-dir <this clone>/plugin`. `/orca <Asana link or text>` reads the ticket (an Asana link through your session's Asana tool, images included), then triages it in the session: `orca prompt` gives the session the instructions, the project profile and the schema; the session reads AGENTS.md, CLAUDE.md and the code, and writes the assessment; `orca plan -` checks it and lets ruleset v7 decide the setup, which is saved to `~/.orca/setups` like any other. Orca's rules were measured with Sonnet triage. After you confirm, the session asks the ticket's open questions if it is unclear, starts the worker as a subagent with the setup's model (`haiku`, `sonnet`, `opus` or `fable`), and starts the reviewer on its changes, at most 2 rounds. It runs setups with one worker. On a complex ticket (ruleset v7), a read-only agent first writes a design from the full ticket, its image descriptions and your answers; the work starts only after you approve it, and the design goes to the worker and the reviewers. After the work, the strong review and, for frontend packages, a design review (against the `impeccable` skill's guidance if it is installed) send their findings back together, at most 2 rounds.
- **Progress on stderr:** `orca triage` names each step as it starts and ends with the time taken. `orca run` prints a line when each agent starts and ends, with its time and cost, and one short line per tool call: the file, the pattern, or a command's first line up to any heredoc. A command's own arguments do show, so a token passed on a command line can appear. The run record keeps only each agent's final result. `--quiet` hides these lines. A setup with a design stop (ruleset v7, K1) gets one warning first: `orca run` runs the design agent like any reviewer and doesn't wait for your OK; `/orca` does.
- **`orca run`** without an argument runs the repo's newest saved setup and prints which one. A name that isn't an existing path picks a saved setup: the exact file name, with or without `.json`, or a part only one file name contains. Several matches are listed, and no match lists the newest five; both exit 2. An existing path runs as given. The record goes to `~/.orca/runs/<repo name>-<hash>/<run id>/` unless `--record-root` names another folder.

- **`orca init`** asks for the providers, checks each key with `GET /v1/models` (no paid call), then the triage model, the tier models and tracing. It writes nothing before you confirm the summary: `orca.config.json` at the git root (or `--dir`), the keys you typed, a base URL and a personal OTLP endpoint into `~/.orca/.env` (folder mode 700 when new, file mode 600, other lines kept), and the project profile. Key values are never printed. A key already in your environment is not copied. At the end it offers a sample triage, the only step that calls a model (once, default No). For CI: `orca init --yes`, with `--provider`, `--base-url`, `--triage-model`, `--tier light=<id>`, `--tracing`, `--skip-checks`, `--force` and `--quiet`; keys come only from the environment. Exit codes: 0 written or up to date, 1 a failed check with `--yes` or a failed write, 2 a usage error or a question without a terminal, 130 Ctrl+C.
- **The project profile** is a plain scan of the repository, no model call: stack, package manager, dependencies, areas with their file and test counts, test commands, and agent docs such as `AGENTS.md` or `CLAUDE.md`. It is stored at the project's git root as `.orca/profile.json`, built on the first triage if missing, and meant to be committed so the team reuses it.
- **Settings** come from the team's `orca.config.json` at the project's git root and your personal `~/.orca/.env` (see Configuration). `ORCA_REPO` points at another directory if needed.
- **`orca ui [--port N]`** serves the web UI for the repo's saved setups on `http://127.0.0.1:4600`, or the next free port, and prints the URL. With `--port N` it uses N, or exits 1 if N is in use. It lists them newest first, picks up a new triage within 3 s, and builds the handoff command like `--handoff`. It reads files only, needs no key, and answers only pages from 127.0.0.1 or localhost. Run `bun run build` in this clone once first.
- **`/orca ui`** starts `orca ui` in the background from your Claude Code session and shows its URL.
- **Per work package,** the triage estimates the files it changes, the areas it likely touches, and the hours a developer would need. These are the signals the research finds best at predicting agent success. They are recorded and not used by the rules.

## Output

A triage prints and saves one JSON document of schema `orca.setup/1.0`: the ticket, the project, the assessment, the hardness, the setup with its agents, the decisions and what the triage cost. The zod source is `src/lib/setup.ts`; `schema/orca-setup-1.json` is its JSON Schema, regenerated with `bun run schema`. Versioning: a minor version only adds optional fields, and readers ignore fields they don't know. Anything removed, renamed or made required is a new major version, and the executor refuses a major version it doesn't know.

## Configuration

Settings come from two places:

- **`orca.config.json`**, committed at the project's root (`ORCA_REPO`, else the git root of the working directory, else the working directory). It holds the team's settings: the providers in use, the triage model and harness, the four tier models, web search, and whether and how to trace. Its JSON Schema is `schema/orca-config-1.json`, generated from the zod source in `src/lib/config.ts` with `bun run schema`. The file refuses any key it does not know, so a key or token cannot be committed in it. When it lists `providers`, the triage model and every tier model must use one of them, or the app stops and names the model and where it came from: the env variable, the file key, or the default. `openai-compatible` means `openai:` models sent to `OPENAI_BASE_URL`; listed without `openai`, the app stops while an `openai:` model is in use and `OPENAI_BASE_URL` (or `OPENAI_API_BASE`) is empty, so tickets never reach api.openai.com.
- **The environment** and `~/.orca/.env`, documented in `.env.example`, its template: `mkdir -m 700 -p ~/.orca && cp .env.example ~/.orca/.env && chmod 600 ~/.orca/.env`. A variable set in the environment wins over the file. Orca refuses to start while the file is readable by group or others. The `.env` of the working directory is never read. It holds what is personal: provider keys and base URLs, the OTLP endpoint and its headers. Each `ORCA_*` variable also overrides one team setting. The old `TRIAGE_*` variables are no longer read, and setting one prints a warning.

Each setting is read from the environment first, then from `orca.config.json`, then from the built-in default. The one exception is `providers`: it is a team guardrail, like a no-cloud data policy, so a personal env override cannot pick a model outside it. When an environment value differs from the file, the CLI prints one line per setting on stderr before anything else:

```
note  ORCA_MODEL_STRONG from your environment overrides tiers.strong in orca.config.json (openai:o5 instead of anthropic:claude-opus-5-5).
```

A malformed value in either place stops the app and names the variable or the file and key.

An example `orca.config.json`; every key is optional:

```json
{
  "$schema": "https://raw.githubusercontent.com/kevinkrs/orca/main/schema/orca-config-1.json",
  "providers": ["anthropic"],
  "triageModel": "anthropic:claude-sonnet-5-5",
  "harness": "deepagents",
  "tiers": {
    "light": "anthropic:claude-haiku-5-5",
    "standard": "anthropic:claude-sonnet-5-5",
    "strong": "anthropic:claude-opus-5-5",
    "frontier": "anthropic:claude-fable-5-2"
  },
  "webSearch": { "enabled": true, "maxUses": 3 },
  "tracing": { "enabled": true, "exporter": "otlp" }
}
```

Without a `tracing` block, the environment decides, as before: an OTLP endpoint turns on OTLP, and `ORCA_TRACE_FILE` turns on the trace file. With one, the team decides:

- `"enabled": false` turns both off, even with a personal endpoint or trace file.
- `"exporter": "otlp"` sends to the personal endpoint and writes no trace file. Without an endpoint, the CLI prints one warning and runs without tracing.
- `"exporter": "file"` needs `"file": "triage.jsonl"`, a path relative to the project's root, and sends no OTLP. `ORCA_TRACE_FILE` overrides the path, relative to the working directory.

A personal endpoint or trace file the team turns off gets one note on stderr, e.g. `note  OTEL_EXPORTER_OTLP_ENDPOINT from your environment is ignored: tracing.enabled is false in orca.config.json.`

| Setting | In `orca.config.json` | What it controls | Default |
|---|---|---|---|
| `ORCA_AGENT_MODEL` | `triageModel` | The model that assesses a ticket, as `provider:model-name`. Unset, it is the standard tier's model | the standard tier's model |
| `ORCA_HARNESS` | `harness` | How the assessment runs: `deepagents` (Deep Agents harness, with web search when it is on) or `model` (one plain call to any chat model) | `deepagents` |
| `ORCA_REPO` | | The repository a ticket lands in | the git root of the working directory, else the working directory |
| `ORCA_TRACE_FILE` | `tracing.file` | A file that gets one JSON line per triage, for any log or tracing system. From the file, it is relative to the project's root | off |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL` | | Key and endpoint of the provider | the provider's own API |
| `CLAUDE_CODE_OAUTH_TOKEN` | | `orca run` only: bill the Claude Code agents to your Claude subscription. Create it with `claude setup-token`. It wins over `ANTHROPIC_API_KEY`, which then only pays for the triage; `orca run` prints which one bills (managed Claude Code settings that set an API key would still win), and on a subscription each stage's `cost_usd` is an estimate | none; `orca run` uses `ANTHROPIC_API_KEY` |
| `ORCA_WEB_SEARCH`, `ORCA_WEB_SEARCH_MAX_USES` | `webSearch.enabled`, `webSearch.maxUses` | Whether the triage may search the web, and how often per model call | `false`, `3` |
| `ORCA_MODEL_LIGHT`, `_STANDARD`, `_STRONG`, `_FRONTIER` | `tiers.light`, `.standard`, `.strong`, `.frontier` | Which model each tier of the proposed setup stands for, as `provider:model-name` | `anthropic:claude-haiku-5-5`, `anthropic:claude-sonnet-5-5`, `anthropic:claude-opus-5-5`, `anthropic:claude-fable-5-2` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | | Where the triage sends its trace, over OTLP HTTP/protobuf. Tracing is off while neither is set, or when `orca.config.json` turns it off or picks the file exporter | off |
| `OTEL_EXPORTER_OTLP_HEADERS` | | Headers for the OTLP backend, e.g. its API key, as `key=value` pairs | none |
| `OTEL_SERVICE_NAME` | | The service name on every span | `orca` |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | | Milliseconds one export may take, retries included. The CLI waits for the export before it exits, so this caps the wait when the backend is down | `10000` |
| `ASANA_TOKEN` | | Your Asana personal access token, to read the task behind an Asana link. Create one in Asana under Settings, Apps, Developer apps | none; Asana links fail with a hint to set it or paste the text |

Rules pick a tier, not a model, so a team on another provider, or a mix of providers, only changes the tier settings. The web search is Anthropic's hosted tool and is switched off automatically when the triage model is not an `anthropic:` model.

### Two ways to run it

- **Local and tool-agnostic:** `ORCA_HARNESS=model` and, if wanted, `ORCA_TRACE_FILE=triage.jsonl`. The triage is one model call, and each result is a JSON line any tracing or logging system can ingest.
- **LangChain stack:** `ORCA_HARNESS=deepagents`. The assessment runs in the Deep Agents harness and can search the web.

Either way, with `OTEL_EXPORTER_OTLP_ENDPOINT` set the triage writes one OpenTelemetry trace: a span per step, and a span per model call and tool run with the OTel GenAI attributes (model, provider, tokens). Message content is never put on a span, since tickets can hold personal data. A local Phoenix needs no account: `docker run -p 6006:6006 -e PHOENIX_ENABLE_AUTH=false arizephoenix/phoenix:version-22.1.0` (Phoenix 22 turns authentication on by default), then `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006`.

LangChain's own LangSmith tracing is switched off at startup, so an old `~/.orca/.env` with `LANGSMITH_TRACING=true` or `LANGCHAIN_TRACING_V2=true` sends nothing to LangSmith. To trace to LangSmith, use its OTLP endpoint.

On the same ticket the plain call used 1,496 input tokens and the Deep Agents harness 7,130.

### Local inference

The triage runs on a local model through any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). The model must support tool calling.

```
ORCA_AGENT_MODEL=openai:qwen3.8:27b-mlx
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_API_KEY=local
```

## Research

`docs/research/triage-foundations.md` holds the published evidence the ruleset rests on, with a verdict per rule. The thresholds in the rules are first guesses and not measured.
