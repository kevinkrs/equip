import { writeFile } from "node:fs/promises";
import { teamConfigJsonSchema } from "./lib/config";
import { setupJsonSchema } from "./lib/setup";

// bun run schema: writes the JSON Schemas of orca.setup/1 and orca.config.json from their zod source; a test fails when they drift.
await writeFile(
	new URL("../schema/orca-setup-1.json", import.meta.url),
	setupJsonSchema(),
);
await writeFile(
	new URL("../schema/orca-config-1.json", import.meta.url),
	teamConfigJsonSchema(),
);
