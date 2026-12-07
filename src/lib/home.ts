import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Setup } from "./setup";

// Lowercase ASCII words joined by "-": safe in a path and in a shell command. "grün" becomes "grun".
const slug = (s: string) =>
	s
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40)
		.replace(/-$/, "");

// Orca's own files about a repo live outside it, under ~/.orca/<kind>/<repo name>-<hash of its path>.
export const orcaDir = (
	kind: "setups" | "runs",
	repo: string,
	home = homedir(),
) => {
	const path = resolve(repo);
	return join(
		home,
		".orca",
		kind,
		`${slug(basename(path)) || "repo"}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`,
	);
};

// --out's copy of the setup; its folder may not exist yet.
export function writeCopy(path: string, json: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${json}\n`);
}

// Every triage's setup is kept, so a run never depends on having passed --out.
export function saveSetup(
	json: string,
	title: string,
	repo: string,
	now = new Date(),
	home = homedir(),
) {
	const path = join(
		orcaDir("setups", repo, home),
		`${now.toISOString().replace(/[:.]/g, "-")}-${slug(title) || "ticket"}.json`,
	);
	writeCopy(path, json);
	return path;
}

// How saveSetup names a file; anything else in the folder is ignored.
const SAVED = /^\d{4}-\d\d-\d\dT[\w-]*\.json$/;

// File names start with the ISO time, so newest first is a reverse sort.
const savedFiles = (dir: string) => {
	try {
		return readdirSync(dir)
			.filter((f) => SAVED.test(f))
			.sort()
			.reverse();
	} catch {
		return [];
	}
};

const readSetupFile = (path: string) => {
	try {
		const parsed = Setup.safeParse(JSON.parse(readFileSync(path, "utf8")));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
};

// Saved files never change, so each is parsed once per process; null marks one that doesn't parse.
const listed = new Map<string, { title: string; score: number }>();

// The UI's list: the repo's saved setups that parse, newest first, by file name without .json.
export function listSetups(repo: string, home = homedir()) {
	const dir = orcaDir("setups", repo, home);
	return savedFiles(dir).flatMap((f) => {
		const path = join(dir, f);
		if (!listed.has(path)) {
			// Only parsed setups are cached: a file caught mid-write is read again on the next poll.
			const setup = readSetupFile(path);
			if (setup)
				listed.set(path, {
					title: setup.ticket.title,
					score: setup.hardness.score,
				});
		}
		const entry = listed.get(path);
		return entry ? [{ id: f.slice(0, -5), ...entry }] : [];
	});
}

// One setup by the id the browser sends. SAVED allows no "/" or "..", so the id can't leave the folder.
export function readSetup(id: string, repo: string, home = homedir()) {
	return SAVED.test(`${id}.json`)
		? readSetupFile(join(orcaDir("setups", repo, home), `${id}.json`))
		: undefined;
}

// The repo's setup that `orca run` means: the newest with no name, else the one name picks out.
export function findSetup(
	name: string | undefined,
	repo: string,
	home = homedir(),
): { path: string } | { error: string } {
	const dir = orcaDir("setups", repo, home);
	const files = savedFiles(dir);
	if (!files.length)
		return { error: `No setups in ${dir} yet. Run orca triage first.` };
	const list = (fs: string[]) => fs.map((f) => `  ${f}`).join("\n");
	if (name === undefined) return { path: join(dir, files[0]) };
	const exact = files.find((f) => f === name || f === `${name}.json`);
	if (exact) return { path: join(dir, exact) };
	// Against the name without .json, so "setup.json" never matches part of "…-onboarding-setup.json".
	const hits = files.filter((f) => f.slice(0, -5).includes(name));
	if (hits.length === 1) return { path: join(dir, hits[0]) };
	if (hits.length)
		return {
			error: `"${name}" matches several setups in ${dir}:\n${list(hits)}`,
		};
	return {
		error: `No setup matches "${name}" in ${dir}. Newest:\n${list(files.slice(0, 5))}`,
	};
}
