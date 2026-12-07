import assert from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { orcaDir, saveSetup, writeCopy } from "./home";

test("each repo gets its own folder under ~/.orca, named for the repo and stable for its path", () => {
	const home = "/home/ada";
	const a = orcaDir("setups", "/work/shop", home);
	assert.match(a, /^\/home\/ada\/\.orca\/setups\/shop-[0-9a-f]{8}$/);
	assert.equal(orcaDir("setups", "/work/shop", home), a);
	// Two clones with the same folder name don't share a folder.
	assert.notEqual(orcaDir("setups", "/other/shop", home), a);
	assert.equal(
		orcaDir("runs", "/work/shop", home),
		a.replace("/setups/", "/runs/"),
	);
});

test("a setup is saved under the repo's folder, named by time and ticket title", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const setup = { ticket: { title: "Fix the Checkout button: it's grey!" } };
	const path = saveSetup(
		setup,
		"/work/shop",
		new Date("2026-12-07T09:05:03.120Z"),
		home,
	);
	assert.equal(dirname(path), orcaDir("setups", "/work/shop", home));
	assert.equal(
		basename(path),
		"2026-12-07T09-05-03-120Z-fix-the-checkout-button-it-s-grey.json",
	);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), setup);
});

test("a title with no letters or digits still gives a file name", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const path = saveSetup(
		{ ticket: { title: "???" } },
		"/work/shop",
		new Date("2026-12-07T09:05:03.120Z"),
		home,
	);
	assert.equal(basename(path), "2026-12-07T09-05-03-120Z-ticket.json");
});

test("a copy for --out lands in a folder that doesn't exist yet", () => {
	const root = mkdtempSync(join(tmpdir(), "out-"));
	const path = join(root, "a", "b", "setup.json");
	writeCopy(path, '{"x":1}');
	assert.equal(readFileSync(path, "utf8"), '{"x":1}\n');
});
