import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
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

// Runs, and setups saved before they moved into the repo, live outside it, under ~/.equip/<kind>/<repo name>-<hash of its path>.
export const equipDir = (
	kind: "setups" | "runs",
	repo: string,
	home = homedir(),
) => {
	const path = resolve(repo);
	return join(
		home,
		".equip",
		kind,
		`${slug(basename(path)) || "repo"}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`,
	);
};

// --out's copy of the setup; its folder may not exist yet.
export function writeCopy(path: string, json: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${json}\n`);
}

// New setups go into the repo, which a sandboxed session can write; older ones are still read from ~/.equip.
const setupDirs = (repo: string, home: string) => [
	join(resolve(repo), ".equip", "setups"),
	equipDir("setups", repo, home),
];

// Every triage's setup is kept, so a run never depends on having passed --out.
// A setup holds the ticket's full text, so its folder ignores itself and is never committed.
export function saveSetup(
	json: string,
	title: string,
	repo: string,
	now = new Date(),
) {
	const [dir] = setupDirs(repo, homedir());
	const path = join(
		dir,
		`${now.toISOString().replace(/[:.]/g, "-")}-${slug(title) || "ticket"}.json`,
	);
	writeCopy(path, json);
	const ignore = join(dir, ".gitignore");
	if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
	return path;
}

// How saveSetup names a file; anything else in the folder is ignored.
const SAVED = /^\d{4}-\d\d-\d\dT[\w-]*\.json$/;

// Both folders' saved files by name, newest first: names start with the ISO time, so that is a reverse sort.
// A name in both folders counts once, from the repo's.
const savedFiles = (repo: string, home: string) => {
	const byName = new Map<string, string>();
	for (const dir of setupDirs(repo, home)) {
		let names: string[] = [];
		try {
			names = readdirSync(dir).filter((f) => SAVED.test(f));
		} catch {}
		for (const f of names) if (!byName.has(f)) byName.set(f, join(dir, f));
	}
	return [...byName.keys()]
		.sort()
		.reverse()
		.map((name) => ({ name, path: byName.get(name) as string }));
};

const readSetupFile = (path: string) => {
	try {
		const parsed = Setup.safeParse(JSON.parse(readFileSync(path, "utf8")));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
};

// Saved files never change, so each parsed setup is cached once per process; a file that fails to parse is read again on the next poll.
const listed = new Map<string, { title: string; score: number }>();

// The UI's list: the repo's saved setups that parse, newest first, by file name without .json.
export function listSetups(repo: string, home = homedir()) {
	return savedFiles(repo, home).flatMap(({ name: f, path }) => {
		if (!listed.has(path)) {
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

// One setup by the id the browser sends. SAVED allows no "/" or "..", so the id can't leave the folders.
export function readSetup(id: string, repo: string, home = homedir()) {
	if (!SAVED.test(`${id}.json`)) return undefined;
	const found = savedFiles(repo, home).find((f) => f.name === `${id}.json`);
	return found && readSetupFile(found.path);
}

// The repo's setup that `equip run` means: the newest with no name, else the one name picks out.
export function findSetup(
	name: string | undefined,
	repo: string,
	home = homedir(),
): { path: string } | { error: string } {
	const saved = savedFiles(repo, home);
	const [dir] = setupDirs(repo, home);
	if (!saved.length)
		return { error: `No setups in ${dir} yet. Run equip triage first.` };
	const files = saved.map((f) => f.name);
	const pathOf = (f: string) => ({
		path: saved.find((s) => s.name === f)?.path as string,
	});
	const list = (fs: string[]) => fs.map((f) => `  ${f}`).join("\n");
	if (name === undefined) return pathOf(files[0]);
	const exact = files.find((f) => f === name || f === `${name}.json`);
	if (exact) return pathOf(exact);
	// Against the name without .json, so "setup.json" never matches part of "…-onboarding-setup.json".
	const hits = files.filter((f) => f.slice(0, -5).includes(name));
	if (hits.length === 1) return pathOf(hits[0]);
	if (hits.length)
		return {
			error: `"${name}" matches several setups:\n${list(hits)}`,
		};
	return {
		error: `No setup matches "${name}". Newest:\n${list(files.slice(0, 5))}`,
	};
}
