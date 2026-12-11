# Security

## Reporting a vulnerability

Please report it privately through GitHub's [private vulnerability reporting](https://github.com/kevinkrs/orca/security/advisories/new), not in a public issue. Include what you found, how to reproduce it and what it lets an attacker do. You'll get a reply within 7 days.

Fixes land on `main`.

## What Orca touches

- **Keys** live in `~/.orca/.env`, outside every repository. The CLI runs with `bun --no-env-file`, so it never loads the `.env` of the folder it runs in.
- **Ticket text and the project profile** go to the model provider you configure. An Asana link is read through the Asana API with your `ASANA_TOKEN`. OpenTelemetry export is off unless you set an endpoint, and its spans carry no message content.
- **Local files hold the full ticket text:** the saved setups in `~/.orca/setups/`, and the trace file when the file exporter is on (`tracing.file` or `ORCA_TRACE_FILE`).
- **`orca run`** starts Claude Code workers in your repository that edit files and run shell commands without asking (`--permission-mode dontAsk`). The ticket text is their task, so treat a ticket from someone you don't trust like code from them.
- **`orca ui`** listens on 127.0.0.1 only.
