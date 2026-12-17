import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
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

// A checkout's folder name: its name, made safe, and a hash of its path, so two clones named alike never share one.
const checkoutFolder = (repo: string) => {
	const path = resolve(repo);
	return `${slug(basename(path)) || "repo"}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
};

// Runs, and setups saved before they moved into the repo, live outside it, under ~/.equip/<kind>/<checkout folder>.
export const equipDir = (
	kind: "setups" | "runs",
	repo: string,
	home = homedir(),
) => join(home, ".equip", kind, checkoutFolder(repo));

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

// This checkout's own setup folders, in the order saveSetup tries them. Each is [the folder that gets
// the .gitignore, the folder the setup goes in]. First a subfolder per checkout in the main checkout,
// so worktrees share one list but a bare equip run never picks another checkout's ticket; then this
// checkout's own .equip/setups; then ~/.equip, where older versions saved and a sandbox that can't write the repo still can.
const ownDirs = (repo: string, home: string, main = mainCheckout(repo)) => {
	const dirs: [string, string][] = [
		[repoSetups(repo), repoSetups(repo)],
		[dirname(equipDir("setups", repo, home)), equipDir("setups", repo, home)],
	];
	if (main)
		dirs.unshift([
			repoSetups(main),
			join(repoSetups(main), checkoutFolder(repo)),
		]);
	return dirs;
};

// Every folder a setup of this repo can be in: this checkout's own, and every checkout's subfolder in the main checkout.
const allDirs = (repo: string, home: string) => {
	const main = mainCheckout(repo);
	let shared: string[] = [];
	if (main)
		try {
			shared = readdirSync(repoSetups(main), { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => join(repoSetups(main), e.name));
		} catch {}
	return [...ownDirs(repo, home, main).map(([, dir]) => dir), ...shared];
};

const privateDir = (dir: string) => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	// mkdir leaves a folder that already exists as it was.
	chmodSync(dir, 0o700);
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
	for (const [root, dir] of ownDirs(repo, home))
		try {
			// A symlink could lead the ticket text into a tracked or shared folder.
			for (const p of new Set([dirname(root), root, dir]))
				if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
					throw new Error(`${p} is a symlink`);
			privateDir(root);
			const ignore = join(root, ".gitignore");
			if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
			privateDir(dir);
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

// The folders' saved files by name, newest first: names start with the ISO time, so that is a reverse sort.
// A name in several folders counts once, from the first.
const savedFiles = (dirs: string[]) => {
	const byName = new Map<string, string>();
	for (const dir of dirs) {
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
	return savedFiles(allDirs(repo, home)).flatMap(({ name: f, path }) => {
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
	const found = savedFiles(allDirs(repo, home)).find(
		(f) => f.name === `${id}.json`,
	);
	return found && readSetupFile(found.path);
}

// The repo's setup that `equip run` means: the newest with no name, else the one name picks out.
export function findSetup(
	name: string | undefined,
	repo: string,
	home = homedir(),
): { path: string; from?: string } | { error: string } {
	// With no name, only this checkout's own setups: another worktree's newest is another ticket.
	const own = ownDirs(repo, home);
	const ownSet = new Set(own.map(([, dir]) => dir));
	// A setup found in another checkout's folder says so: it is another worktree's ticket.
	const hit = (path: string) =>
		ownSet.has(dirname(path))
			? { path }
			: { path, from: basename(dirname(path)) };
	const saved = savedFiles(
		name === undefined ? own.map(([, dir]) => dir) : allDirs(repo, home),
	);
	if (!saved.length)
		return {
			error: `No setups in ${own[0][1]} yet. Run equip triage first.`,
		};
	const list = (fs: { name: string }[]) =>
		fs.map((f) => `  ${f.name}`).join("\n");
	if (name === undefined) return { path: saved[0].path };
	const exact = saved.find((f) => f.name === name || f.name === `${name}.json`);
	if (exact) return hit(exact.path);
	// Against the name without .json, so "setup.json" never matches part of "…-onboarding-setup.json".
	const hits = saved.filter((f) => f.name.slice(0, -5).includes(name));
	if (hits.length === 1) return hit(hits[0].path);
	if (hits.length)
		return {
			error: `"${name}" matches several setups:\n${list(hits)}`,
		};
	return {
		error: `No setup matches "${name}". Newest:\n${list(saved.slice(0, 5))}`,
	};
}
