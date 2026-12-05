import { writeFile } from "node:fs/promises";
import { setupJsonSchema } from "./lib/setup";

// bun run schema: writes the JSON Schema of orca.setup/1 from its zod source; a test fails when they drift.
await writeFile(
	new URL("../schema/orca-setup-1.json", import.meta.url),
	setupJsonSchema(),
);
