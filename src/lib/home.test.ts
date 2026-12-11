import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setupOf } from "#/executor/fixtures";
import { equipDir, findSetup, listSetups, saveSetup, writeCopy } from "./home";

test("the UI's list parses each saved file once: a later poll only lists the folder", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const repo = "/work/shop";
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
	const path = saveSetup(
		JSON.stringify(setup),
		"Fix pay",
		repo,
		undefined,
		home,
	);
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
	const repo = "/work/shop";
	const path = saveSetup("", "Fix pay", repo, undefined, home);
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

test("a setup is saved under the repo's folder, named by time and ticket title", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const path = saveSetup(
		'{"x":1}',
		"Fix the Checkout button: it's grey!",
		"/work/shop",
		new Date("2026-12-07T09:05:03.120Z"),
		home,
	);
	assert.equal(dirname(path), equipDir("setups", "/work/shop", home));
	assert.equal(
		basename(path),
		"2026-12-07T09-05-03-120Z-fix-the-checkout-button-it-s-grey.json",
	);
	assert.equal(readFileSync(path, "utf8"), '{"x":1}\n');
});

test("umlauts in a title keep their letters; a title with none still gives a file name", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const at = new Date("2026-12-07T09:05:03.120Z");
	assert.equal(
		basename(saveSetup("{}", "Kasse: Knopf grün ändern", "/w/s", at, home)),
		"2026-12-07T09-05-03-120Z-kasse-knopf-grun-andern.json",
	);
	assert.equal(
		basename(saveSetup("{}", "???", "/w/s", at, home)),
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
		error: `"fix" matches several setups in ${s.dir}:\n  2026-12-07T10-00-00-000Z-fix-checkout.json\n  2026-12-07T09-00-00-000Z-fix-login.json`,
	});
});

test("no match lists the newest five", () => {
	const names = [1, 2, 3, 4, 5, 6].map(
		(h) => `2026-12-07T0${h}-00-00-000Z-t${h}.json`,
	);
	const s = setups(...names);
	assert.deepEqual(s.find("nope"), {
		error: `No setup matches "nope" in ${s.dir}. Newest:\n${names
			.slice(1)
			.reverse()
			.map((n) => `  ${n}`)
			.join("\n")}`,
	});
});

test("a repo without setups says to triage first", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	assert.deepEqual(findSetup(undefined, "/work/shop", home), {
		error: `No setups in ${equipDir("setups", "/work/shop", home)} yet. Run equip triage first.`,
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
