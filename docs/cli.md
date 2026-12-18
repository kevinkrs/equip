# The equip command

The `equip` command triages, runs and configures outside a Claude Code session.

## Run it from inside a project

The triage runs from inside the repository a ticket lands in, so it knows that codebase. `npx @kevinkrs/equip <command>` runs the published release with Node.js 20.12 or newer. In a clone of this repo, `bun run build:cli` then `bun link` gives an `equip` command that runs `dist/cli/equip.mjs` (`bun unlink` removes it; rebuild after a `git pull`); `bun --no-env-file <clone>/src/cli.ts` runs the source without a build. Equip never reads the `.env` of the folder it runs in, so a project's own keys are never billed by Equip.

**Upgrading from Orca:** move `~/.orca` to `~/.equip` (keep its modes, 700 for the folder and 600 for `.env`), rename `ORCA_*` variables to `EQUIP_*`, and rename `orca.config.json` to `equip.config.json` in your repos. The `.equip/profile.json` profile is rebuilt on the next triage; delete the old `.orca/` folder.

```
cd ~/code/my-project
equip install                                 # add the /equip plugin to Claude Code
equip init                                    # set up equip.config.json and ~/.equip/.env, step by step
equip profile                                 # build or refresh the project profile
equip triage "<link or text>"                 # triage a ticket against this project
equip triage "<link or text>" --out=setup.json # also write a copy of the setup to a file
equip triage "<link or text>" --handoff       # print the claude command that runs the setup in your own session
equip prompt                                  # the /equip skill: triage instructions, profile and schema for your session
equip plan - < assessment.json                # the /equip skill: check the session's assessment, apply the ruleset, save, print the plan
equip run                                     # run the newest setup's agents; the record goes to ~/.equip/runs
equip run checkout                            # run the saved setup whose file name contains "checkout"
equip ui                                      # show this repo's saved setups in the browser
```

- **Every triage keeps its setup** as `<time>-<title>.json` in the main checkout's `.equip/setups/<checkout name>-<hash of its path>/`: each checkout, the main one and every linked worktree, has its own subfolder there. A setup saved from a worktree so outlives it and shows in the main checkout's `equip ui`. When that folder can't be written (a sandbox, or a symlinked `.equip`), the setup goes to the current checkout's `.equip/setups/`, then to `~/.equip/setups/<checkout name>-<hash of its path>/`. Equip writes a `.gitignore` with `*` into `.equip/setups/` before any setup, so git never commits a setup and the ticket text in it. Each folder Equip saves into is set to mode 700 and each new setup is 600, so setups saved from now on are private to your user; older files keep their modes. `equip ui` and a named `equip run` read every checkout's subfolder, this checkout's `.equip/setups/` and its `~/.equip/setups/` folder, including setups saved by older versions. `equip run` without a name only takes this checkout's own setups, never another worktree's. Its last two stderr lines name the file and the next step: `equip run`, or, with `--handoff`, running the printed command. Stdout stays the setup JSON. `--out` writes an extra copy and creates missing folders.
- **`equip triage --handoff`** prints, instead of the setup JSON, one command for your own interactive Claude Code session: `claude --model <lead> --agents '<json>' '<prompt>'`. The lead is the setup's orchestrator, or its one worker. Every other agent (workers under an orchestrator, the reviewer) is an `--agents` entry with its model and tools from the setup, which Claude Code enforces. The prompt holds the packages, the rule that each is done when it meets the repo's definition of done in AGENTS.md or CLAUDE.md, or else when its tests pass and typecheck and lint are clean, the scope rule, the worker order under an orchestrator, the review rule (at most 2 rounds), and, for an unclear ticket, the rule to ask its open questions first and wait for your answers. The ticket comes last, as data. Unlike `equip run`, it runs with your own settings and permission prompts, and nothing is recorded. A setup with a design stop or a design review (ruleset v7, complex tickets) gets no command, here or in `equip ui`: run it with `/equip`.
- **The `/equip` Claude Code plugin** (in `plugin/`) runs the whole path inside your Claude Code session, with no model key. Install it with `npx @kevinkrs/equip install`, which runs `claude plugin marketplace add kevinkrs/equip` and `claude plugin install equip@equip`, or with `claude plugin install equip --marketplace kevinkrs/equip`. If you installed `equip@equip-local` from a clone before, remove it first: `claude plugin uninstall equip@equip-local`, then `claude plugin marketplace remove equip-local`. The plugin's `bin/equip` runs `npx -y @kevinkrs/equip@<plugin version>`, so it needs Node.js; an `equip` already on your PATH, such as a `bun link`ed clone, comes first. From a clone, install it with `claude plugin marketplace add <this clone>` and `claude plugin install equip@equip`; it then loads in place, so after a `git pull` a new Claude Code session or `/reload-plugins` picks up the change. To try it without installing, start `claude --plugin-dir <this clone>/plugin`. `/equip <Asana or GitHub issue link, or text>` reads the ticket (an Asana link through your session's Asana tool, images included; a GitHub issue link with `gh issue view --json title,body,comments`), then triages it in the session: `equip prompt` gives the session the instructions, the project profile and the schema; the session reads AGENTS.md, CLAUDE.md and the code, and writes the assessment; `equip plan -` checks it and lets ruleset v7 decide the setup, which is saved to this checkout's subfolder of the main checkout's `.equip/setups` like any other. Equip's rules were measured with Sonnet triage. After you confirm, the session asks the ticket's open questions if it is unclear, starts the worker as a subagent with the setup's model (`haiku`, `sonnet`, `opus` or `fable`), and starts the reviewer on its changes, at most 2 rounds. It runs setups with one worker. On a complex ticket (ruleset v7), a read-only agent first writes a design from the full ticket, its image descriptions and your answers; the session asks you to approve it before the work starts, and the design goes to the worker and the reviewers. After the work, the strong review and, for frontend packages, a design review (against the `impeccable` skill's guidance if it is installed) send their findings back together, at most 2 rounds.
- **Progress on stderr:** `equip triage` names each step as it starts and ends with the time taken. `equip run` prints a line when each agent starts and ends, with its time and cost, and one short line per tool call: the file, the pattern, or a command's first line up to any heredoc. A command's own arguments do show, so a token passed on a command line can appear. The run record keeps only each agent's final result. `--quiet` hides these lines. A setup with a design stop (ruleset v7, K1) gets one warning first: `equip run` runs the design agent like any reviewer and doesn't wait for your OK; `/equip` tells the session to wait.
- **`equip run`** without an argument runs this checkout's newest saved setup and prints which one. A name that isn't an existing path picks a saved setup from any checkout, with a warning when it comes from another one: the exact file name, with or without `.json`, or a part only one file name contains. Several matches are listed, and no match lists the newest five; both exit 2. An existing path runs as given. The record goes to `~/.equip/runs/<repo name>-<hash>/<run id>/` unless `--record-root` names another folder.

- **`equip init`** asks for the providers, checks each key with `GET /v1/models` (no paid call), then the triage model, the tier models and tracing. It writes nothing before you confirm the summary: `equip.config.json` at the git root (or `--dir`), the keys you typed, a base URL and a personal OTLP endpoint into `~/.equip/.env` (folder mode 700 when new, file mode 600, other lines kept), and the project profile. Key values are never printed. A key already in your environment is not copied. At the end it offers a sample triage, the only step that calls a model (once, default No). For CI: `equip init --yes`, with `--provider`, `--base-url`, `--triage-model`, `--tier light=<id>`, `--tracing`, `--skip-checks`, `--force` and `--quiet`; keys come only from the environment. Exit codes: 0 written or up to date, 1 a failed check with `--yes` or a failed write, 2 a usage error or a question without a terminal, 130 Ctrl+C.
- **The project profile** is a plain scan of the repository, no model call: stack, package manager, dependencies, areas with their file and test counts, test commands, and agent docs such as `AGENTS.md` or `CLAUDE.md`. It is stored at the project's git root as `.equip/profile.json`, built on the first triage if missing, and meant to be committed so the team reuses it.
- **Settings** come from the team's `equip.config.json` at the project's git root and your personal `~/.equip/.env` (see Configuration). `EQUIP_REPO` points at another directory if needed.
- **`equip ui [--port N]`** serves the web UI for the repo's saved setups on `http://127.0.0.1:4600`, or the next free port, and prints the URL. With `--port N` it uses N, or exits 1 if N is in use. It lists them newest first, picks up a new triage within 3 s, and builds the handoff command like `--handoff`. It reads files only, needs no key, and answers only pages from 127.0.0.1 or localhost. The npm package ships the UI build; in a clone, run `bun run build` once first.
- **`/equip ui`** starts `equip ui` in the background from your Claude Code session and shows its URL.
- **Per work package,** the triage estimates the files it changes, the areas it likely touches, and the hours a developer would need. These are the signals the research finds best at predicting agent success. They are recorded and not used by the rules.

## Output

A triage prints and saves one JSON document of schema `equip.setup/1.0`: the ticket, the project, the assessment, the hardness, the setup with its agents, the decisions and what the triage cost. The zod source is `src/lib/setup.ts`; `schema/equip-setup-1.json` is its JSON Schema, regenerated with `bun run schema`. Versioning: a minor version only adds optional fields, and readers ignore fields they don't know. Anything removed, renamed or made required is a new major version, and the executor refuses a major version it doesn't know.

## Configuration

Settings come from two places:

- **`equip.config.json`**, committed at the project's root (`EQUIP_REPO`, else the git root of the working directory, else the working directory). It holds the team's settings: the providers in use, the triage model and harness, the four tier models, web search, and whether and how to trace. Its JSON Schema is `schema/equip-config-1.json`, generated from the zod source in `src/lib/config.ts` with `bun run schema`. The file refuses any key it does not know, so a key or token cannot be committed in it. When it lists `providers`, the triage model and every tier model must use one of them, or the app stops and names the model and where it came from: the env variable, the file key, or the default. `openai-compatible` means `openai:` models sent to `OPENAI_BASE_URL`; listed without `openai`, the app stops while an `openai:` model is in use and `OPENAI_BASE_URL` (or `OPENAI_API_BASE`) is empty, so tickets never reach api.openai.com.
- **The environment** and `~/.equip/.env`, documented in `.env.example`, its template: `mkdir -m 700 -p ~/.equip && cp .env.example ~/.equip/.env && chmod 600 ~/.equip/.env`. A variable set in the environment wins over the file. Equip refuses to start while the file is readable by group or others. If the file can't be read at all, as in a sandbox that denies `.env` files, `equip prompt`, `plan`, `ui` and `profile` print a note and go on without it; the other commands stop. The `.env` of the working directory is never read. It holds what is personal: provider keys and base URLs, the OTLP endpoint and its headers. Each `EQUIP_*` variable also overrides one team setting. The old `TRIAGE_*` and `ORCA_*` variables are no longer read, and setting one in the environment prints a warning.

Each setting is read from the environment first, then from `equip.config.json`, then from the built-in default. The one exception is `providers`: it is a team guardrail, like a no-cloud data policy, so a personal env override cannot pick a model outside it. When an environment value differs from the file, the CLI prints one line per setting on stderr before anything else:

```
note  EQUIP_MODEL_STRONG from your environment overrides tiers.strong in equip.config.json (openai:o5 instead of anthropic:claude-opus-5-5).
```

A malformed value in either place stops the app and names the variable or the file and key.

An example `equip.config.json`; every key is optional:

```json
{
  "$schema": "https://raw.githubusercontent.com/kevinkrs/equip/main/schema/equip-config-1.json",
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

Without a `tracing` block, the environment decides, as before: an OTLP endpoint turns on OTLP, and `EQUIP_TRACE_FILE` turns on the trace file. With one, the team decides:

- `"enabled": false` turns both off, even with a personal endpoint or trace file.
- `"exporter": "otlp"` sends to the personal endpoint and writes no trace file. Without an endpoint, the CLI prints one warning and runs without tracing.
- `"exporter": "file"` needs `"file": "triage.jsonl"`, a path relative to the project's root, and sends no OTLP. `EQUIP_TRACE_FILE` overrides the path, relative to the working directory.

A personal endpoint or trace file the team turns off gets one note on stderr, e.g. `note  OTEL_EXPORTER_OTLP_ENDPOINT from your environment is ignored: tracing.enabled is false in equip.config.json.`

| Setting | In `equip.config.json` | What it controls | Default |
|---|---|---|---|
| `EQUIP_AGENT_MODEL` | `triageModel` | The model that assesses a ticket, as `provider:model-name`. Unset, it is the standard tier's model | the standard tier's model |
| `EQUIP_HARNESS` | `harness` | How the assessment runs: `deepagents` (Deep Agents harness, with web search when it is on) or `model` (one plain call to any chat model) | `deepagents` |
| `EQUIP_REPO` | | The repository a ticket lands in | the git root of the working directory, else the working directory |
| `EQUIP_TRACE_FILE` | `tracing.file` | A file that gets one JSON line per triage, for any log or tracing system. From the file, it is relative to the project's root | off |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL` | | Key and endpoint of the provider | the provider's own API |
| `CLAUDE_CODE_OAUTH_TOKEN` | | `equip run` only: bill the Claude Code agents to your Claude subscription. Create it with `claude setup-token`. It wins over `ANTHROPIC_API_KEY`, which then only pays for the triage; `equip run` prints which one bills (managed Claude Code settings that set an API key would still win), and on a subscription each stage's `cost_usd` is an estimate | none; `equip run` uses `ANTHROPIC_API_KEY` |
| `EQUIP_WEB_SEARCH`, `EQUIP_WEB_SEARCH_MAX_USES` | `webSearch.enabled`, `webSearch.maxUses` | Whether the triage may search the web, and how often per model call | `false`, `3` |
| `EQUIP_MODEL_LIGHT`, `_STANDARD`, `_STRONG`, `_FRONTIER` | `tiers.light`, `.standard`, `.strong`, `.frontier` | Which model each tier of the proposed setup stands for, as `provider:model-name` | `anthropic:claude-haiku-5-5`, `anthropic:claude-sonnet-5-5`, `anthropic:claude-opus-5-5`, `anthropic:claude-fable-5-2` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | | Where the triage sends its trace, over OTLP HTTP/protobuf. Tracing is off while neither is set, or when `equip.config.json` turns it off or picks the file exporter | off |
| `OTEL_EXPORTER_OTLP_HEADERS` | | Headers for the OTLP backend, e.g. its API key, as `key=value` pairs | none |
| `OTEL_SERVICE_NAME` | | The service name on every span | `equip` |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | | Milliseconds one export may take, retries included. The CLI waits for the export before it exits, so this caps the wait when the backend is down | `10000` |
| `ASANA_TOKEN` | | Your Asana personal access token, to read the task behind an Asana link. Create one in Asana under Settings, Apps, Developer apps | none; Asana links fail with a hint to set it or paste the text |

Rules pick a tier, not a model, so a team on another provider, or a mix of providers, only changes the tier settings. The web search is Anthropic's hosted tool and is switched off automatically when the triage model is not an `anthropic:` model.

### Two ways to run it

- **Local and tool-agnostic:** `EQUIP_HARNESS=model` and, if wanted, `EQUIP_TRACE_FILE=triage.jsonl`. The triage is one model call, and each result is a JSON line any tracing or logging system can ingest.
- **LangChain stack:** `EQUIP_HARNESS=deepagents`. The assessment runs in the Deep Agents harness and can search the web.

Either way, with `OTEL_EXPORTER_OTLP_ENDPOINT` set the triage writes one OpenTelemetry trace: a span per step, and a span per model call and tool run with the OTel GenAI attributes (model, provider, tokens). Message content is never put on a span, since tickets can hold personal data. A local Phoenix needs no account: `docker run -p 6006:6006 -e PHOENIX_ENABLE_AUTH=false arizephoenix/phoenix:version-22.1.0` (Phoenix 22 turns authentication on by default), then `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006`.

LangChain's own LangSmith tracing is switched off at startup, so an old `~/.equip/.env` with `LANGSMITH_TRACING=true` or `LANGCHAIN_TRACING_V2=true` sends nothing to LangSmith. To trace to LangSmith, use its OTLP endpoint.

On the same ticket the plain call used 1,496 input tokens and the Deep Agents harness 7,130.

### Local inference

The triage runs on a local model through any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). The model must support tool calling.

```
EQUIP_AGENT_MODEL=openai:qwen3.8:27b-mlx
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_API_KEY=local
```

