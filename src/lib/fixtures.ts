import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { userEnvPath } from "./config";

// Each test repo gets its own temp home next to it, so no test touches the real ~/.equip/.env.
export const homeOf = (root: string) => `${root}-home`;
export const envAt = (root: string) => userEnvPath(homeOf(root));
export const writeEnv = (root: string, text: string, mode = 0o600) => {
	mkdirSync(dirname(envAt(root)), { recursive: true, mode: 0o700 });
	writeFileSync(envAt(root), text, { mode });
};
