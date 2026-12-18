# Security

## Reporting a vulnerability

Please report it privately through GitHub's [private vulnerability reporting](https://github.com/kevinkrs/equip/security/advisories/new), not in a public issue. Include what you found, how to reproduce it and what it lets an attacker do. You'll get a reply within 7 days.

Fixes land on `main`.

## What Equip touches

- **Keys** live in `~/.equip/.env`, outside every repository. The shipped CLI runs on Node.js, which loads no `.env`, and the source runs with `bun --no-env-file`, so neither loads the `.env` of the folder it runs in.
- **Ticket text and the project profile** go to the model provider you configure. An Asana link is read through the Asana API with your `ASANA_TOKEN`. In `/equip`, a GitHub issue link is read with your `gh` login, comments included; anyone who can comment on the issue writes part of the ticket. OpenTelemetry export is off unless you set an endpoint, and its spans carry no message content.
- **Local files hold the full ticket text:** the saved setups in the main checkout's `.equip/setups/`, one subfolder per checkout (git-ignored by a `.gitignore` Equip writes there; folders Equip saves into are mode 700 and new setups 600, older files keep their modes), or the fallbacks and older ones in the current checkout's `.equip/setups/` and `~/.equip/setups/`, and the trace file when the file exporter is on (`tracing.file` or `EQUIP_TRACE_FILE`).
- **`equip run`** starts Claude Code workers in your repository that edit files and run shell commands without asking (`--permission-mode dontAsk`). The ticket text is their task, so treat a ticket from someone you don't trust like code from them.
- **`equip ui`** listens on 127.0.0.1 only.
