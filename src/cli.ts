import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { triage } from "./lib/agent";
import { config } from "./lib/config";
import { PROFILE_PATH, writeProfile } from "./lib/profile";
import { recordTriage } from "./lib/store";
import { flushTracing } from "./lib/tracing";

// Runs from inside the project a ticket lands in:
//   bun <this repo>/src/cli.ts profile             build or refresh the project profile
//   bun <this repo>/src/cli.ts triage [--] <link|text> [--out <file>]
//                                                  triage a ticket against that project, optionally writing the setup to a file
// Settings come from the .env in the working directory. With VITE_CONVEX_URL set, the result also shows in the web app.
const usage =
	"Usage: cli.ts profile | cli.ts triage [--] <ticket link or text> [--out <file>]";
const args = (() => {
	try {
		return parseArgs({
			options: { out: { type: "string" } },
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

if (command === "profile" && !rest.length && out === undefined) {
	const p = await writeProfile(config.repo);
	console.log(
		`Wrote ${PROFILE_PATH}: ${p.name}, ${p.files} files, ${p.areas.length} areas, ${p.tests.files} test files.`,
	);
} else if (command === "triage" && rest.length && out !== "") {
	const input = rest.join(" ");
	const run = () => triage(input, config.repo);
	const url = process.env.VITE_CONVEX_URL;
	try {
		const t = await (url ? recordTriage(url, input, run) : run());
		const json = JSON.stringify(t, null, 2);
		console.log(json);
		// The setup is already on stdout, so a failed write is not a failed triage.
		if (out)
			await writeFile(out, `${json}\n`).catch((e) => {
				console.error(
					`Could not write ${out}: ${e instanceof Error ? e.message : e}`,
				);
				process.exitCode = 1;
			});
	} catch (e) {
		console.error(`Triage failed: ${e instanceof Error ? e.message : e}`);
		process.exitCode = 1;
	} finally {
		await awaitAllCallbacks();
		await flushTracing();
	}
} else {
	console.error(usage);
	process.exitCode = 2;
}
