#!/usr/bin/env -S bun --no-env-file
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadUserEnv } from "./lib/config";
import { PROFILE_PATH, writeProfile } from "./lib/profile";

// Runs from inside the project a ticket lands in, as equip (the Node build in dist/cli), or as bun --no-env-file <this repo>/src/cli.ts:
//   equip install                                 add the equip plugin to Claude Code (claude plugin marketplace add, then install)
//   equip init [flags]                            set up equip.config.json and ~/.equip/.env, asking, or from flags with --yes
//   equip profile                                 build or refresh the project profile
//   equip triage [--] <link|text> [--out <file>]  triage a ticket against that project; the setup is saved under the repo's .equip/setups, and --out writes a copy;
//                                                --handoff prints the claude command that runs the setup in your own session
//   equip prompt                                  print the triage instructions, profile and schema for the /equip skill's session
//   equip plan -                                  read the session's assessment JSON on stdin; print the plan the /equip skill runs
//   equip run [<setup.json>|<name>] [--record-root <dir>]  run a setup's stages with claude from PATH and print the run record;
//                                                without a path, this checkout's newest saved setup or the one whose name matches
//   equip ui [--port N]                           serve the web UI of the repo's saved setups on 127.0.0.1
// Settings come from the environment and ~/.equip/.env, then equip.config.json at the project's root.
// No other .env is read: Node loads none, and this file's shebang turns Bun's autoload off, so a repo's key is never billed by equip.
const usage =
	"Usage: equip install | equip init [flags] | equip profile | equip triage [--] <ticket link or text> [--out <file>] [--quiet] [--handoff] | equip prompt | equip plan - | equip run [<setup.json> or name] [--record-root <dir>] [--run-id <id>] [--tier-only] [--quiet] | equip ui [--port N]";
if (["--help", "-h", "help"].includes(process.argv[2] ?? "")) {
	console.log(usage);
	process.exit(0);
}
const envError = loadUserEnv(
	process.env,
	homedir(),
	process.argv[2] === "init",
	["prompt", "plan", "ui", "profile"].includes(process.argv[2]),
);
if (envError?.startsWith("note")) console.error(envError);
else if (envError) {
	console.error(envError);
	process.exit(1);
}
// init comes first: it must run without loading the team file it is about to write.
if (process.argv[2] === "init") {
	const { runInit } = await import("./lib/init-run");
	process.exitCode = await runInit(process.argv.slice(3), {
		cwd: process.cwd(),
		env: process.env,
		io: {
			input: process.stdin,
			out: process.stdout,
			err: process.stderr,
			isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
		},
		home: homedir(),
	});
	process.exit();
}
if (process.argv[2] === "install") {
	const { installCommand } = await import("./lib/install");
	process.exit(installCommand());
}
// The /equip skill's commands: the session triages, so no model key is needed.
if (process.argv[2] === "prompt" || process.argv[2] === "plan") {
	const { sessionCommand } = await import("./lib/session-triage");
	process.exitCode = await sessionCommand(process.argv.slice(2));
	process.exit();
}
// ui only reads saved setups: no team file, no key. It keeps running until Ctrl-C.
if (process.argv[2] === "ui") {
	const { uiCommand } = await import("./lib/ui-server");
	const code = await uiCommand(process.argv.slice(3));
	if (code !== undefined) process.exit(code);
	await new Promise(() => {});
}
// run reads no team file: the setup already holds every decision.
if (process.argv[2] === "run") {
	const { runCommand } = await import("./executor/run-cli");
	process.exitCode = await runCommand(process.argv.slice(3), process.env);
	process.exit();
}
const args = (() => {
	try {
		return parseArgs({
			options: {
				out: { type: "string" },
				quiet: { type: "boolean" },
				handoff: { type: "boolean" },
			},
			allowPositionals: true,
			strict: true,
		});
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
		return undefined;
	}
})();
const [command, ...rest] = args?.positionals ?? [];
const out = args?.values.out;
const quiet = args?.values.quiet;
const handoff = args?.values.handoff;
const input = rest.join(" ");

if (
	command === "profile" &&
	!rest.length &&
	out === undefined &&
	!quiet &&
	!handoff
) {
	const { config } = await import("./lib/settings");
	const p = await writeProfile(config.repo);
	console.log(
		`Wrote ${resolve(config.repo, PROFILE_PATH)}: ${p.name}, ${p.files} files, ${p.areas.length} areas, ${p.tests.files} test files.`,
	);
} else if (
	command === "triage" &&
	// "-" was the plugin's stdin form; it never reads stdin now, so it must not become a paid triage of "-".
	!["", "-"].includes(input.trim()) &&
	out !== ""
) {
	const { config } = await import("./lib/settings");
	const { triage } = await import("./lib/agent");
	const { saveSetup, writeCopy } = await import("./lib/home");
	const { flushTracing } = await import("./lib/tracing");
	const say = quiet ? undefined : (line: string) => console.error(line);
	const began = Date.now();
	let saved: string | undefined;
	let next = "equip run";
	try {
		const t = await triage(input, config.repo, undefined, say);
		say?.(`Done in ${((Date.now() - began) / 1000).toFixed(1)} s`);
		const json = JSON.stringify(t, null, 2);
		if (handoff) {
			const { handoffCommand, needsPlugin } = await import(
				"./executor/handoff"
			);
			try {
				console.log(handoffCommand(t));
				next = "run the command above in a terminal at your repo root";
			} catch (e) {
				console.error(`No handoff: ${e instanceof Error ? e.message : e}`);
				process.exitCode = 1;
				// equip run would skip the design OK.
				if (needsPlugin(t)) next = "/equip";
			}
		} else console.log(json);
		// The setup is printed (or, with --handoff, saved below), so a failed copy is not a failed triage.
		if (out)
			try {
				writeCopy(out, json);
			} catch (e) {
				console.error(
					`Could not write ${out}: ${e instanceof Error ? e.message : e}`,
				);
				process.exitCode = 1;
			}
		try {
			saved = saveSetup(json, t.ticket.title, config.repo);
		} catch (e) {
			console.error(
				`Could not save the setup: ${e instanceof Error ? e.message : e}`,
			);
			process.exitCode = 1;
		}
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		console.error(`Triage failed: ${why}`);
		// The SDKs' own messages for a missing key (Anthropic, then OpenAI); a key that used to sit in the project's .env is no longer read.
		if (/API key not found|Missing credentials/.test(why))
			console.error(
				"Equip reads keys from ~/.equip/.env and the environment, not from a project's .env.",
			);
		process.exitCode = 1;
	} finally {
		await flushTracing();
	}
	// Last on stderr, after any tracing warning: the setup just saved is this checkout's newest.
	if (saved) console.error(`Setup saved: ${saved}\nNext: ${next}`);
} else {
	console.error(usage);
	process.exitCode = 2;
}
