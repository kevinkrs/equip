# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on the approach before you build it.

## Setup

Equip runs on [Bun](https://bun.sh) 1.4.4, the version CI pins.

```sh
bun install --frozen-lockfile
bun --no-env-file test
bun run typecheck
bun run check
```

CI runs these checks on every pull request. `--no-env-file` keeps Bun from loading a local `.env` into the tests. Keys for the CLI go in `~/.equip/.env` (see `.env.example`); `bun run bench` reads a gitignored `.env.bench`. Never commit a key.

## Pull requests

- One change per pull request, with tests for new behaviour.
- Say what changed, why, and how you checked it.
- A change to the ruleset (`src/lib/agent.ts`) needs a reason: a source or a measured run.

By contributing you agree that your contribution is licensed under the Apache License 2.0, as the rest of the project.
