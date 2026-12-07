import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

// Orca's own files about a repo live outside it, under ~/.orca/<kind>/<repo name>-<hash of its path>.
export const orcaDir = (
	kind: "setups" | "runs",
	repo: string,
	home = homedir(),
) =>
	join(
		home,
		".orca",
		kind,
		`${basename(repo)}-${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`,
	);

// Every triage's setup is kept, so a run never depends on having passed --out.
export function saveSetup(
	setup: { ticket: { title: string } },
	repo: string,
	now = new Date(),
	home = homedir(),
) {
	const slug =
		setup.ticket.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40)
			.replace(/-$/, "") || "ticket";
	const dir = orcaDir("setups", repo, home);
	mkdirSync(dir, { recursive: true });
	const path = join(
		dir,
		`${now.toISOString().replace(/[:.]/g, "-")}-${slug}.json`,
	);
	writeFileSync(path, `${JSON.stringify(setup, null, 2)}\n`);
	return path;
}

// --out's copy of the setup; its folder may not exist yet.
export function writeCopy(path: string, json: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${json}\n`);
}
