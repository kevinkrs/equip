import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { triage } from "./lib/agent";
import { config } from "./lib/config";
import { PROFILE_PATH, writeProfile } from "./lib/profile";
import { recordTriage } from "./lib/store";

// Runs from inside the project a ticket lands in:
//   bun <this repo>/src/cli.ts profile             build or refresh the project profile
//   bun <this repo>/src/cli.ts triage <link|text>  triage a ticket against that project
// Settings come from the .env in the working directory. With VITE_CONVEX_URL set, the result also shows in the web app.
const [command, ...rest] = process.argv.slice(2);
const usage = "Usage: cli.ts profile | cli.ts triage <ticket link or text>";

if (command === "profile") {
	const p = await writeProfile(config.repo);
	console.log(
		`Wrote ${PROFILE_PATH}: ${p.name}, ${p.files} files, ${p.areas.length} areas, ${p.tests.files} test files.`,
	);
} else if (command === "triage" && rest.length) {
	const input = rest.join(" ");
	const run = () => triage(input, config.repo);
	const url = process.env.VITE_CONVEX_URL;
	try {
		const t = await (url ? recordTriage(url, input, run) : run());
		console.log(JSON.stringify(t, null, 2));
	} catch (e) {
		console.error(`Triage failed: ${e instanceof Error ? e.message : e}`);
		process.exitCode = 1;
	} finally {
		await awaitAllCallbacks();
	}
} else {
	console.error(usage);
	process.exitCode = 2;
}
