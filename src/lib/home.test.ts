import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setupOf } from "#/executor/fixtures";
import {
	equipDir,
	findSetup,
	listSetups,
	readSetup,
	saveSetup,
	writeCopy,
} from "./home";

test("the UI's list parses each saved file once: a later poll only lists the folder", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const repo = mkdtempSync(join(tmpdir(), "repo-"));
	const setup = setupOf([
		{
			id: "a",
			name: "a",
			area: "backend",
			complexity: 2,
			reason: "",
			dependsOn: [],
			files: 1,
			paths: [],
			humanHours: 1,
		},
	]);
	const path = saveSetup(JSON.stringify(setup), "Fix pay", repo);
	const first = listSetups(repo, home);
	assert.deepStrictEqual(first, [
		{
			id: basename(path, ".json"),
			title: "Fix pay",
			score: setup.hardness.score,
		},
	]);
	// Saved files never change, so garbage written over one doesn't show: it is never read again.
	writeFileSync(path, "{ not json");
	assert.deepStrictEqual(listSetups(repo, home), first);
});

test("a setup read while it is still being written shows up on the next poll", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const repo = mkdtempSync(join(tmpdir(), "repo-"));
	const path = saveSetup("", "Fix pay", repo);
	assert.deepStrictEqual(listSetups(repo, home), []);
	writeFileSync(
		path,
		JSON.stringify(
			setupOf([
				{
					id: "a",
					name: "a",
					area: "backend",
					complexity: 2,
					reason: "",
					dependsOn: [],
					files: 1,
					paths: [],
					humanHours: 1,
				},
			]),
		),
	);
	assert.equal(listSetups(repo, home).length, 1);
});

test("each repo gets its own folder under ~/.equip, named for the repo and stable for its path", () => {
	const home = "/home/ada";
	const a = equipDir("setups", "/work/shop", home);
	assert.match(a, /^\/home\/ada\/\.equip\/setups\/shop-[0-9a-f]{8}$/);
	assert.equal(equipDir("setups", "/work/shop", home), a);
	// Two clones with the same folder name don't share a folder.
	assert.notEqual(equipDir("setups", "/other/shop", home), a);
	assert.equal(
		equipDir("runs", "/work/shop", home),
		a.replace("/setups/", "/runs/"),
	);
});

test("a relative or trailing-slash repo path names the same folder as the absolute one", () => {
	const home = "/home/ada";
	assert.equal(
		equipDir("setups", ".", home),
		equipDir("setups", process.cwd(), home),
	);
	assert.equal(
		equipDir("setups", "/work/shop/", home),
		equipDir("setups", "/work/shop", home),
	);
});

test("a repo folder with spaces or umlauts gets a plain folder name", () => {
	assert.match(
		equipDir("setups", "/work/Mein Laden Grün", "/home/ada"),
		/\/mein-laden-grun-[0-9a-f]{8}$/,
	);
});

test("a setup is saved in the repo's .equip/setups, named by time and ticket title, and git never sees it", () => {
	// Real path: git names the checkout by it.
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "repo-")));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	const path = saveSetup(
		'{"x":1}',
		"Fix the Checkout button: it's grey!",
		repo,
		new Date("2026-12-07T09:05:03.120Z"),
	);
	// Each checkout has its own subfolder, named as under ~/.equip.
	assert.equal(
		dirname(path),
		join(repo, ".equip", "setups", basename(equipDir("setups", repo))),
	);
	assert.equal(
		basename(path),
		"2026-12-07T09-05-03-120Z-fix-the-checkout-button-it-s-grey.json",
	);
	assert.equal(readFileSync(path, "utf8"), '{"x":1}\n');
	assert.equal(
		readFileSync(join(repo, ".equip", "setups", ".gitignore"), "utf8"),
		"*\n",
	);
	assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
	assert.equal(statSync(dirname(dirname(path))).mode & 0o777, 0o700);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(
		execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
			cwd: repo,
			encoding: "utf8",
		}),
		"",
	);
});

test("worktrees save into their own subfolders of the main checkout: the main checkout lists all, a bare run picks only its own", () => {
	const main = realpathSync(mkdtempSync(join(tmpdir(), "repo-")));
	const git = (cwd: string, ...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@t", ...args],
			{ cwd, stdio: "ignore" },
		);
	git(main, "init", "-q");
	git(main, "commit", "-q", "--allow-empty", "-m", "init");
	const [a, b] = ["a", "b"].map((n) => {
		const wt = join(main, "..", `${basename(main)}-${n}`);
		git(main, "worktree", "add", "-q", wt);
		return wt;
	});
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const setup = JSON.stringify(
		setupOf([
			{
				id: "a",
				name: "a",
				area: "backend",
				complexity: 2,
				reason: "",
				dependsOn: [],
				files: 1,
				paths: [],
				humanHours: 1,
			},
		]),
	);
	const inA = saveSetup(setup, "a", a, new Date("2026-12-01T10:00:00Z"), home);
	const inB = saveSetup(setup, "b", b, new Date("2026-12-02T10:00:00Z"), home);
	assert.equal(dirname(dirname(inA)), join(main, ".equip", "setups"));
	assert.equal(dirname(dirname(inB)), join(main, ".equip", "setups"));
	assert.notEqual(dirname(inA), dirname(inB));
	assert.deepEqual(findSetup(undefined, a, home), { path: inA });
	assert.deepEqual(findSetup(undefined, b, home), { path: inB });
	assert.deepEqual(
		listSetups(main, home).map((s) => s.id),
		[basename(inB, ".json"), basename(inA, ".json")],
	);
	// A named setup from another checkout is found, and says where it came from.
	assert.deepEqual(findSetup("-a", b, home), {
		path: inA,
		from: basename(dirname(inA)),
	});
	assert.deepEqual(findSetup("-b", b, home), { path: inB });
	assert.match(
		(findSetup(undefined, main, home) as { error: string }).error,
		new RegExp(`^No setups in ${join(main, ".equip", "setups")}/`),
	);
});

test("a folder that already exists is made private before a setup goes in", () => {
	const repo = mkdtempSync(join(tmpdir(), "repo-"));
	mkdirSync(join(repo, ".equip", "setups"), { recursive: true, mode: 0o755 });
	chmodSync(join(repo, ".equip", "setups"), 0o755);
	const path = saveSetup(
		"{}",
		"a",
		repo,
		undefined,
		mkdtempSync(join(tmpdir(), "home-")),
	);
	assert.equal(dirname(path), join(repo, ".equip", "setups"));
	assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
	assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a symlinked or unwritable .equip/setups is passed over for the next folder", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
	const linked = mkdtempSync(join(tmpdir(), "repo-"));
	mkdirSync(join(linked, ".equip"));
	symlinkSync(elsewhere, join(linked, ".equip", "setups"));
	const a = saveSetup("{}", "a", linked, undefined, home);
	assert.equal(dirname(a), equipDir("setups", linked, home));
	assert.deepEqual(readdirSync(elsewhere), []);
	const blocked = mkdtempSync(join(tmpdir(), "repo-"));
	mkdirSync(join(blocked, ".equip"));
	writeFileSync(join(blocked, ".equip", "setups"), "");
	const b = saveSetup("{}", "b", blocked, undefined, home);
	assert.equal(dirname(b), equipDir("setups", blocked, home));
});

test("setups in the repo and the older ones under ~/.equip are listed together, newest first, each name once", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const repo = mkdtempSync(join(tmpdir(), "repo-"));
	const old = equipDir("setups", repo, home);
	mkdirSync(old, { recursive: true });
	const base = setupOf([
		{
			id: "a",
			name: "a",
			area: "backend",
			complexity: 2,
			reason: "",
			dependsOn: [],
			files: 1,
			paths: [],
			humanHours: 1,
		},
	]);
	const setup = (title: string) =>
		JSON.stringify({ ...base, ticket: { ...base.ticket, title } });
	writeFileSync(join(old, "2026-12-01T10-00-00-000Z-a.json"), setup("Old A"));
	writeFileSync(join(old, "2026-12-03T10-00-00-000Z-c.json"), setup("Old C"));
	writeFileSync(join(old, "2026-12-02T10-00-00-000Z-b.json"), setup("Old B"));
	saveSetup(setup("New B"), "b", repo, new Date("2026-12-02T10:00:00.000Z"));
	saveSetup(setup("New D"), "d", repo, new Date("2026-12-04T10:00:00.000Z"));
	assert.deepEqual(
		listSetups(repo, home).map((s) => [s.id, s.title]),
		[
			["2026-12-04T10-00-00-000Z-d", "New D"],
			["2026-12-03T10-00-00-000Z-c", "Old C"],
			["2026-12-02T10-00-00-000Z-b", "New B"],
			["2026-12-01T10-00-00-000Z-a", "Old A"],
		],
	);
	assert.equal(
		readSetup("2026-12-01T10-00-00-000Z-a", repo, home)?.ticket.title,
		"Old A",
	);
	assert.equal(
		readSetup("2026-12-02T10-00-00-000Z-b", repo, home)?.ticket.title,
		"New B",
	);
	assert.deepEqual(findSetup("c", repo, home), {
		path: join(old, "2026-12-03T10-00-00-000Z-c.json"),
	});
	assert.deepEqual(findSetup(undefined, repo, home), {
		path: join(repo, ".equip", "setups", "2026-12-04T10-00-00-000Z-d.json"),
	});
});

test("umlauts in a title keep their letters; a title with none still gives a file name", () => {
	const repo = mkdtempSync(join(tmpdir(), "repo-"));
	const at = new Date("2026-12-07T09:05:03.120Z");
	assert.equal(
		basename(saveSetup("{}", "Kasse: Knopf grün ändern", repo, at)),
		"2026-12-07T09-05-03-120Z-kasse-knopf-grun-andern.json",
	);
	assert.equal(
		basename(saveSetup("{}", "???", repo, at)),
		"2026-12-07T09-05-03-120Z-ticket.json",
	);
});

test("a copy for --out lands in a folder that doesn't exist yet", () => {
	const root = mkdtempSync(join(tmpdir(), "out-"));
	const path = join(root, "a", "b", "setup.json");
	writeCopy(path, '{"x":1}');
	assert.equal(readFileSync(path, "utf8"), '{"x":1}\n');
});

const setups = (...names: string[]) => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const dir = equipDir("setups", "/work/shop", home);
	mkdirSync(dir, { recursive: true });
	for (const n of names) writeFileSync(join(dir, n), "{}");
	return {
		home,
		dir,
		find: (name?: string) => findSetup(name, "/work/shop", home),
	};
};

test("no name picks the repo's newest setup", () => {
	const s = setups(
		"2026-12-07T09-00-00-000Z-old.json",
		"2026-12-07T10-00-00-000Z-new.json",
		"notes.txt",
	);
	assert.deepEqual(s.find(), {
		path: join(s.dir, "2026-12-07T10-00-00-000Z-new.json"),
	});
});

test("a name matches exactly, without .json, or by a unique part of the file name", () => {
	const s = setups(
		"2026-12-07T09-00-00-000Z-fix-login.json",
		"2026-12-07T10-00-00-000Z-fix-checkout.json",
	);
	const checkout = {
		path: join(s.dir, "2026-12-07T10-00-00-000Z-fix-checkout.json"),
	};
	assert.deepEqual(
		s.find("2026-12-07T10-00-00-000Z-fix-checkout.json"),
		checkout,
	);
	assert.deepEqual(s.find("2026-12-07T10-00-00-000Z-fix-checkout"), checkout);
	assert.deepEqual(s.find("checkout"), checkout);
	assert.deepEqual(s.find("2026-12-07T10"), checkout);
});

test("several matches are listed, newest first", () => {
	const s = setups(
		"2026-12-07T09-00-00-000Z-fix-login.json",
		"2026-12-07T10-00-00-000Z-fix-checkout.json",
	);
	assert.deepEqual(s.find("fix"), {
		error: `"fix" matches several setups:\n  2026-12-07T10-00-00-000Z-fix-checkout.json\n  2026-12-07T09-00-00-000Z-fix-login.json`,
	});
});

test("no match lists the newest five", () => {
	const names = [1, 2, 3, 4, 5, 6].map(
		(h) => `2026-12-07T0${h}-00-00-000Z-t${h}.json`,
	);
	const s = setups(...names);
	assert.deepEqual(s.find("nope"), {
		error: `No setup matches "nope". Newest:\n${names
			.slice(1)
			.reverse()
			.map((n) => `  ${n}`)
			.join("\n")}`,
	});
});

test("a repo without setups says to triage first", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	assert.deepEqual(findSetup(undefined, "/work/shop", home), {
		error: "No setups in /work/shop/.equip/setups yet. Run equip triage first.",
	});
});

test("a name ending in .json only matches a whole file name, never part of one", () => {
	const s = setups("2026-12-07T09-00-00-000Z-improve-onboarding-setup.json");
	assert.match(
		(s.find("setup.json") as { error: string }).error,
		/^No setup matches "setup\.json"/,
	);
	assert.deepEqual(s.find("onboarding-setup"), {
		path: join(s.dir, "2026-12-07T09-00-00-000Z-improve-onboarding-setup.json"),
	});
});

test("only files named as triage saves them count; a hand-copied setup.json is not the newest", () => {
	const s = setups("2026-12-07T09-00-00-000Z-real.json", "mine.json");
	assert.deepEqual(s.find(), {
		path: join(s.dir, "2026-12-07T09-00-00-000Z-real.json"),
	});
});
