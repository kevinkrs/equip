import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { repoRoot } from "#/lib/config";
import { AUTH, EXTRA_ENV, runStages } from "./run";

export const RUN_USAGE =
	"Usage: orca run <setup.json> --record-root <dir> [--run-id <id>] [--tier-only]";

/** orca run: runs a setup's stages with claude from PATH, prints run.json, and returns the exit code. */
export function runCommand(
	argv: string[],
	env: Record<string, string | undefined>,
	io = { out: console.log, err: console.error },
): number {
	let a: ReturnType<typeof parse>;
	const parse = () =>
		parseArgs({
			args: argv,
			options: {
				"record-root": { type: "string" },
				"run-id": { type: "string" },
				"tier-only": { type: "boolean" },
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
	const [setupFile, ...extra] = a.positionals;
	const recordRoot = a.values["record-root"];
	if (!setupFile || extra.length || !recordRoot) {
		io.err(RUN_USAGE);
		return 2;
	}
	const auth = AUTH.filter((k) => env[k]);
	if (auth.length !== 1) {
		io.err(`orca run needs exactly one of ${AUTH.join(" or ")} set.`);
		return 2;
	}
	try {
		const summary = runStages({
			setupFile: resolve(setupFile),
			repo: repoRoot(env),
			claudeBin: "claude",
			auth: { [auth[0]]: env[auth[0]] as string },
			runId:
				a.values["run-id"] ?? new Date().toISOString().replace(/[:.]/g, "-"),
			recordRoot: resolve(recordRoot),
			tierOnly: a.values["tier-only"],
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
