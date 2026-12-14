import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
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

export const repoSetups = (repo: string) =>
	join(resolve(repo), ".equip", "setups");

// The main checkout's root. A plan saved from a linked worktree must outlive `git worktree remove`
// and show in the main checkout's equip ui.
const mainCheckout = (repo: string) => {
	try {
		const common = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{ cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		// A submodule's or bare repo's git folder has no checkout as its parent.
		return basename(common) === ".git" ? dirname(common) : undefined;
	} catch {
		return undefined;
	}
};

// Where setups go, in the order saveSetup tries them: the main checkout, this checkout,
// then ~/.equip, where older versions saved them and a sandbox that can't write the repo still can.
const setupDirs = (repo: string, home: string) => {
	const main = mainCheckout(repo);
	return [
		...new Set([
			...(main ? [repoSetups(main)] : []),
			repoSetups(repo),
			equipDir("setups", repo, home),
		]),
	];
};

// Every triage's setup is kept, so a run never depends on having passed --out.
// A setup holds the ticket's full text: its folder ignores itself before anything is written to it, and only the user can read it.
export function saveSetup(
	json: string,
	title: string,
	repo: string,
	now = new Date(),
	home = homedir(),
) {
	const name = `${now.toISOString().replace(/[:.]/g, "-")}-${slug(title) || "ticket"}.json`;
	let failed: unknown;
	for (const dir of setupDirs(repo, home))
		try {
			// A symlink could lead the ticket text into a tracked or shared folder.
			for (const p of [dirname(dir), dir])
				if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
					throw new Error(`${p} is a symlink`);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const ignore = join(dir, ".gitignore");
			if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
			const path = join(dir, name);
			writeFileSync(path, `${json}\n`, { mode: 0o600 });
			return path;
		} catch (e) {
			failed ??= e;
		}
	throw failed;
}

// How saveSetup names a file; anything else in the folder is ignored.
const SAVED = /^\d{4}-\d\d-\d\dT[\w-]*\.json$/;

// Every folder's saved files by name, newest first: names start with the ISO time, so that is a reverse sort.
// A name in several folders counts once, from the first in setupDirs.
const savedFiles = (repo: string, home: string) => {
	const byName = new Map<string, string>();
	for (const dir of setupDirs(repo, home)) {
		let names: string[] = [];
		try {
			names = readdirSync(dir).filter((f) => SAVED.test(f));
		} catch {}
		for (const f of names) if (!byName.has(f)) byName.set(f, join(dir, f));
	}
	return [...byName]
		.sort(([a], [b]) => (a < b ? 1 : -1))
		.map(([name, path]) => ({ name, path }));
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
	if (!saved.length)
		return {
			error: `No setups in ${repoSetups(repo)} yet. Run equip triage first.`,
		};
	const list = (fs: { name: string }[]) =>
		fs.map((f) => `  ${f.name}`).join("\n");
	if (name === undefined) return { path: saved[0].path };
	const exact = saved.find((f) => f.name === name || f.name === `${name}.json`);
	if (exact) return { path: exact.path };
	// Against the name without .json, so "setup.json" never matches part of "…-onboarding-setup.json".
	const hits = saved.filter((f) => f.name.slice(0, -5).includes(name));
	if (hits.length === 1) return { path: hits[0].path };
	if (hits.length)
		return {
			error: `"${name}" matches several setups:\n${list(hits)}`,
		};
	return {
		error: `No setup matches "${name}". Newest:\n${list(saved.slice(0, 5))}`,
	};
}
