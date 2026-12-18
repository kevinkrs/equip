<p align="center"><img src="assets/readme/equip-icon.svg" width="96" alt="Equip logo: an abstract orca head on a navy tile"></p>

# equip

**Agent configuration for complex tickets, decided by rules you can read.**

Equip reads a ticket and writes a plan: which model does the work, whether questions come first, who reviews, and the rule behind each choice. Your Claude Code session picks the plan up and runs it with `/equip`. The plan is a plain file, and a headless export is planned.

The plan isn't enforced yet. Your session is told to follow it, and nothing stops it from doing otherwise.

![The setup for a ticket in the Equip UI: stages, agents and models](assets/readme/canvas.png)

## How it works

1. **Triage.** Your Claude Code session reads the ticket, the project profile, `AGENTS.md` or `CLAUDE.md` and the code. It rates risk and clarity from 1 to 5 and splits the work into packages. It only assesses; it changes nothing.
2. **The ruleset decides.** `equip plan` checks the assessment and applies the fixed ruleset in `src/lib/agent.ts`. The rules pick the setup: a worker on the light or standard tier, a clarify step for unclear tickets, and a review for risky ones. Money, auth or personal data add a security check to the review.
3. **You approve.** Equip shows the plan. Your session asks before it runs anything. If the ticket is unclear, it asks its open questions first.
4. **Execution.** The worker runs as a subagent on the setup's model. The reviewers then read its changes, for at most 2 rounds.

**Complex tickets** (30+ hours across 2+ areas, or complex work on money or auth) get more:
- A design stop when a complexity-4+ package touches money or auth: a read-only agent on the strong tier writes a design, and your session asks you to approve it before the work starts.
- A strong review in place of the standard one, of the complexity-4+ packages, or of every package when the ticket touches money, auth or personal data.
- A design review for frontend packages.

**Every decision names its rule.** The plan lists each rule that fired, its reason, and what would make the setup lighter. The model never picks the setup itself, so the same assessment always gives the same setup.

![The reasoning view: each decision with its rule and reason](assets/readme/reasoning.png)

What `/equip` shows in Claude Code before it asks to run (a public ticket, Wagtail #14477, shortened):

```
Equip setup: hardness 5/5, pipeline
Complex ticket: the packages add up to 46 h across 2 areas, and a package is complexity 4/5 at risk 5/5 and a mistake could damage auth
Triaged by: anthropic:claude-sonnet-5-5 (session)
Design stop: opus (the setup asks for claude-opus-5-5), waits for your OK
Worker: sonnet (the setup asks for claude-sonnet-5-5)
Reviewer: opus (the setup asks for claude-opus-5-5)
Questions before work: no
Packages:
1. token-model APIToken model, token format, hashing and migration (backend)
2. v3-auth BearerTokenAuth, AllowAnonymous, 401 problem response, OpenAPI security and last_used_at (backend)
…
7. docs Docs for token authentication and setting (infra)
```

## What happens after triage

Once you say yes, your session runs the setup step by step.

1. **Your approval.** Your session shows the setup and asks whether to run it. It is told to stop on any answer but yes.
2. **A clean start.** If your working tree has uncommitted changes, Equip says so and suggests a fresh git worktree, so the review sees only the new work.
3. **Clarify, if the ticket is unclear.** The session lists its open questions and waits for your answers. The worker and the reviewers both get them.
4. **The design stop, on complex tickets with money or auth.** A read-only agent on the strong tier writes the design. You read it and decide whether it gets built.
5. **The worker builds.** One subagent, on the model the rules picked, gets the ticket, the packages, your answers and the approved design, and makes the change.
6. **Review and fix.** The reviewers read the diff: a strong review on risky or complex work, and a design review on frontend changes. If they find problems, the worker fixes them and every reviewer checks again, for at most 2 rounds. Anything still open is listed, not hidden.
7. **The report.** You get one line per package, the review result, and what's still open. The lead session is told to leave the code to the agents. That is an instruction, not yet enforced.

## Install

Equip ships as a Claude Code plugin plus the `equip` command it calls. It needs Claude Code and Node.js 20.12 or newer.

```sh
npx @kevinkrs/equip install
```

This adds the `kevinkrs/equip` marketplace to Claude Code and installs the plugin. If you installed `equip@equip-local` from a clone before, remove it first: `claude plugin uninstall equip@equip-local`, then `claude plugin marketplace remove equip-local`. To install with Claude Code alone:

```sh
claude plugin install equip --marketplace kevinkrs/equip
```

The plugin runs the `equip` command through `npx`, pinned to the plugin's version.

### From source

For contributors, with [bun](https://bun.sh):

```sh
git clone https://github.com/kevinkrs/equip.git
cd equip
bun install
bun run build        # the local UI
bun run build:cli    # dist/cli/equip.mjs, the command bun link points to
bun link             # puts `equip` on your PATH, ahead of the plugin's
claude plugin marketplace add "$PWD"
claude plugin install equip@equip
```

The plugin loads in place from the clone, so after a `git pull` a new session or `/reload-plugins` picks up the change; run `bun run build:cli` again for the `equip` command. To try it without installing, start `claude --plugin-dir <clone>/plugin`.

## Use

From inside the repository the ticket belongs to:

```
/equip <ticket link or text>
/equip ui
```

`/equip` runs in your session with your own Claude Code login, so it needs no model key. `/equip ui` starts the local UI on `http://127.0.0.1:4600` and shows the URL. The UI lists the repo's saved setups, newest first. It only reads files and answers only on localhost.

Every triage keeps its setup in `.equip/setups/` in your repository's main checkout, in a subfolder for the checkout it ran in (or, when that can't be written, the current checkout or `~/.equip/setups/`). Git ignores the folder, and setups saved from now on are private to your user. The project profile is a plain scan of the repository (stack, areas, test commands, agent docs), with no model call. It is saved as `.equip/profile.json` and meant to be committed, so your team gets the same setups.

The `equip` command also triages, runs and configures outside a Claude Code session: `equip init`, `equip triage`, `equip run`, and `equip.config.json` for team settings, with tracing to any OpenTelemetry backend. See [docs/cli.md](docs/cli.md).

## Requirements and limits

- **Claude Code only.** The plugin targets Claude Code. Other harnesses aren't supported.
- **macOS or Linux** with Node.js 20.12 or newer.
- **One worker per setup in `/equip`.** Setups with parallel workers aren't run in the session yet.
- **Tickets:** an Asana link (read through your session's Asana tool), a GitHub issue link (read with `gh`), or pasted text. Other trackers: paste the text.
- **The thresholds are first guesses.** The rules rest on published research (`docs/research/triage-foundations.md`), but their thresholds haven't been measured yet. The rules were tuned with Sonnet as the triage model, and the skill tells the session to warn you if it runs a lighter one.
- **Uncommitted changes** are reviewed together with the worker's. Run it in a fresh git worktree to keep them apart.

## Does it work?

On two epic tickets (wagtail #14477 and actual #8878), Equip reached the same result as plain Opus and a hand-built heavy setup: every run resolved the second ticket and none the first, and a blind judge found blocking problems in every diff. It cost 1.4× plain Opus on the first ticket and 2.8× on the second (1.8× in total), and about as much as the heavy setup. With two runs per setup, this is a direction, not a measurement. [Every run, with its cost and test results](bench/results/epics-2026-12-09.md).

We publish every run's result, losses included.

## Roadmap

Next: a live run view, then headless runs in CI. No dates.

## License

Apache-2.0.
