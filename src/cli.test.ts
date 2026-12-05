import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const repo = new URL("..", import.meta.url).pathname;
const changes = () =>
	execFileSync("git", ["status", "--porcelain"], {
		cwd: repo,
		encoding: "utf8",
	});
const before = changes();

// A fresh working directory, so the CLI reads no .env (no Convex writes) and writes no profile into this repo.
const cli = (...args: string[]) =>
	spawnSync("bun", [new URL("cli.ts", import.meta.url).pathname, ...args], {
		cwd: mkdtempSync(join(tmpdir(), "cli-")),
		encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: process.env.HOME },
	});

after(() => assert.equal(changes(), before));

test("an unknown flag prints the usage and exits 2", () => {
	const r = cli("triage", "Fix the typo", "--bogus");
	assert.equal(r.status, 2);
	assert.match(r.stderr, /Usage:/);
});

// An unknown mock task fails before any model call, so that error shows the flag was read.
for (const out of [["--out=x.json"], ["--out", "x.json"]])
	test(`${out.join(" ")} is accepted`, () => {
		const r = cli("triage", "https://app.asana.com/0/0/9999", ...out);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /No mock Asana task/);
	});

test("ticket text starting with - is read after --", () => {
	const r = cli("triage", "--", "- https://app.asana.com/0/0/9999");
	assert.doesNotMatch(r.stderr, /Usage:/);
	assert.equal(r.status, 1);
});

test("an unparsable argument names the problem above the usage", () => {
	const r = cli("triage", "- Checkout button is grey");
	assert.equal(r.status, 2);
	assert.match(
		r.stderr,
		/^Unknown option .*\nUsage: .*triage \[--\] <ticket link or text>/,
	);
});

test("profile refuses --out", () => {
	const r = cli("profile", "--out", "x.json");
	assert.equal(r.status, 2);
	assert.match(r.stderr, /Usage:/);
});
