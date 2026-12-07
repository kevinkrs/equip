#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { PROFILE_PATH, writeProfile } from "./lib/profile";

// Runs from inside the project a ticket lands in, as orca after bun link, or as bun <this repo>/src/cli.ts:
//   orca init [flags]                            set up orca.config.json and .env, asking, or from flags with --yes
//   orca profile                                 build or refresh the project profile
//   orca triage [--] <link|text> [--out <file>]  triage a ticket against that project; the setup is saved under ~/.orca/setups, and --out writes a copy;
//                                                --handoff prints the claude command that runs the setup in your own session;
//                                                a ticket of - is read from stdin
//   orca prompt                                  print the triage instructions, profile and schema for the /orca skill's session
//   orca plan -                                  read the session's assessment JSON on stdin; print the plan the /orca skill runs
//   orca run [<setup.json>|<name>] [--record-root <dir>]  run a setup's stages with claude from PATH and print the run record;
//                                                without a path, the repo's newest saved setup or the one whose name matches
// Settings come from the .env in the working directory, then orca.config.json at the project's root.
// With ORCA_CONVEX_URL set, the result also shows in the web app. Not VITE_CONVEX_URL: that is the project's own app.
const usage =
	"Usage: orca init [flags] | orca profile | orca triage [--] <ticket link or text> [--out <file>] [--quiet] [--handoff] | orca prompt | orca plan - | orca run [<setup.json> or name] [--record-root <dir>] [--run-id <id>] [--tier-only] [--quiet]";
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
	});
	process.exit();
}
// The /orca skill's commands: the session triages, so no model key is needed.
if (process.argv[2] === "prompt" || process.argv[2] === "plan") {
	const { sessionCommand } = await import("./lib/session-triage");
	process.exitCode = await sessionCommand(process.argv.slice(2));
	process.exit();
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
// - keeps a ticket out of the shell line: write it to a file and pipe it in.
const text = rest.join(" ");
const input =
	command === "triage" && text === "-" ? readFileSync(0, "utf8") : text;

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
} else if (command === "triage" && input.trim() && out !== "") {
	const { config } = await import("./lib/settings");
	const { triage } = await import("./lib/agent");
	const { recordTriage } = await import("./lib/store");
	const { saveSetup, writeCopy } = await import("./lib/home");
	const { flushTracing } = await import("./lib/tracing");
	const say = quiet ? undefined : (line: string) => console.error(line);
	const run = () => triage(input, config.repo, undefined, say);
	const began = Date.now();
	const url = process.env.ORCA_CONVEX_URL;
	let saved: string | undefined;
	let printed = false;
	try {
		const t = await (url
			? recordTriage(url, input, run, (m) => console.error(m))
			: run());
		say?.(`Done in ${((Date.now() - began) / 1000).toFixed(1)} s`);
		const json = JSON.stringify(t, null, 2);
		if (handoff) {
			const { handoffCommand } = await import("./executor/handoff");
			try {
				console.log(handoffCommand(t));
				printed = true;
			} catch (e) {
				console.error(`No handoff: ${e instanceof Error ? e.message : e}`);
				process.exitCode = 1;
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
		console.error(`Triage failed: ${e instanceof Error ? e.message : e}`);
		process.exitCode = 1;
	} finally {
		await flushTracing();
	}
	// Last on stderr, after any tracing warning: the setup just saved is the repo's newest.
	if (saved)
		console.error(
			`Setup saved: ${saved}\nNext: ${printed ? "run the command above in a terminal at your repo root" : "orca run"}`,
		);
} else {
	console.error(usage);
	process.exitCode = 2;
}
