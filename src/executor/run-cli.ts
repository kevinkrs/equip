import { statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { repoRoot } from "#/lib/config";
import { equipDir, findSetup } from "#/lib/home";
import { AUTH, EXTRA_ENV, runStages } from "./run";

export const RUN_USAGE =
	"Usage: equip run [<setup.json> or part of a saved setup's name] [--record-root <dir>] [--run-id <id>] [--tier-only] [--quiet]";

/** equip run: runs a setup's stages with claude from PATH, prints run.json, and returns the exit code. */
export async function runCommand(
	argv: string[],
	env: Record<string, string | undefined>,
	io = { out: console.log, err: console.error },
): Promise<number> {
	let a: ReturnType<typeof parse>;
	const parse = () =>
		parseArgs({
			args: argv,
			options: {
				"record-root": { type: "string" },
				"run-id": { type: "string" },
				"tier-only": { type: "boolean" },
				quiet: { type: "boolean" },
			},
			allowPositionals: true,
			strict: true,
		});
	try {
		a = parse();
	} catch (e) {
		io.err(e instanceof Error ? e.message : String(e));
		io.err(RUN_USAGE);
		return 2;
	}
	const [given, ...extra] = a.positionals;
	if (extra.length) {
		io.err(RUN_USAGE);
		return 2;
	}
	// The subscription token wins: ~/.equip/.env often holds an API key for the triage as well.
	const auth = AUTH.find((k) => env[k]);
	if (!auth) {
		io.err(
			"equip run needs CLAUDE_CODE_OAUTH_TOKEN (run `claude setup-token` for a Claude subscription) or ANTHROPIC_API_KEY.",
		);
		return 2;
	}
	io.err(
		auth === "CLAUDE_CODE_OAUTH_TOKEN"
			? "billing: Claude subscription (CLAUDE_CODE_OAUTH_TOKEN)"
			: "billing: API key (ANTHROPIC_API_KEY)",
	);
	const repo = repoRoot(env);
	const home = env.HOME || undefined;
	// A file runs as given; a path that isn't one is an error; anything else names a saved setup.
	let setupFile = given;
	const isFile = given && statSync(given, { throwIfNoEntry: false })?.isFile();
	if (given && !isFile && given.includes(sep)) {
		io.err(`No such file: ${given}`);
		return 2;
	}
	if (!isFile) {
		const found = findSetup(given, repo, home);
		if ("error" in found) {
			io.err(found.error);
			return 2;
		}
		setupFile = found.path;
		io.err(`setup: ${basename(found.path)}`);
		if (found.from)
			io.err(
				`warning  this setup was saved from another checkout (${found.from})`,
			);
	}
	try {
		const summary = await runStages({
			setupFile: resolve(setupFile as string),
			repo,
			claudeBin: "claude",
			auth: { [auth]: env[auth] as string },
			runId:
				a.values["run-id"] ?? new Date().toISOString().replace(/[:.]/g, "-"),
			// Default: outside the repo, so the agents can't edit their own record.
			recordRoot: resolve(
				a.values["record-root"] ?? equipDir("runs", repo, home),
			),
			tierOnly: a.values["tier-only"],
			progress: a.values.quiet ? undefined : io.err,
			// Telemetry and the proxy reach the claude processes; nothing else of this env does.
			extraEnv: Object.fromEntries(
				EXTRA_ENV.flatMap((k) => (env[k] ? [[k, env[k] as string]] : [])),
			),
		});
		io.out(JSON.stringify(summary, null, 2));
		return summary.status === "ok" ? 0 : 1;
	} catch (e) {
		io.err(`Run failed: ${e instanceof Error ? e.message : e}`);
		return 1;
	}
}
