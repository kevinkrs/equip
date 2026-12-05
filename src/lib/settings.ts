import { readConfig, readTeamConfig, repoRoot } from "./config";

// The settings this process runs with. Kept apart from config.ts, so init can read and write a broken team file without loading it.
const repo = repoRoot(process.env);
export const config = {
	...readConfig(process.env, readTeamConfig(repo)),
	repo,
};
// Printed when the module loads, so once per process and before any other output.
for (const n of config.notices) console.error(n);
