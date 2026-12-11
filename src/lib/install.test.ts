import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const cli = new URL("../cli.ts", import.meta.url).pathname;

// A fake claude that logs its arguments and exits with $FAIL_ADD, $FAIL_UPDATE or $FAIL_INSTALL.
const install = (env: Record<string, string>, withClaude = true) => {
	const tools = mkdtempSync(join(tmpdir(), "install-bin-"));
	const log = join(tools, "log");
	writeFileSync(log, "");
	if (withClaude)
		writeFileSync(
			join(tools, "claude"),
			`#!/bin/sh\necho "$*" >> "${log}"\ncase "$3" in\n  add) exit \${FAIL_ADD:-0} ;;\n  update) exit \${FAIL_UPDATE:-0} ;;\n  *) exit \${FAIL_INSTALL:-0} ;;\nesac\n`,
			{ mode: 0o755 },
		);
	const r = spawnSync(process.execPath, [cli, "install"], {
		encoding: "utf8",
		env: {
			PATH: `${tools}:/usr/bin:/bin`,
			HOME: mkdtempSync(join(tmpdir(), "install-home-")),
			...env,
		},
	});
	return { ...r, calls: readFileSync(log, "utf8").trim().split("\n") };
};

test("install adds the marketplace, then installs equip@equip", () => {
	const r = install({});
	assert.equal(r.status, 0, r.stderr);
	assert.deepStrictEqual(r.calls, [
		"plugin marketplace add kevinkrs/equip",
		"plugin install equip@equip",
	]);
	assert.match(r.stdout, /\/equip <ticket link or text>/);
});

test("a re-run whose add fails updates the marketplace and still installs", () => {
	const r = install({ FAIL_ADD: "1" });
	assert.equal(r.status, 0, r.stderr);
	assert.deepStrictEqual(r.calls, [
		"plugin marketplace add kevinkrs/equip",
		"plugin marketplace update equip",
		"plugin install equip@equip",
	]);
});

test("add and update both failing stop before the install and name the update", () => {
	const r = install({ FAIL_ADD: "1", FAIL_UPDATE: "4" });
	assert.equal(r.status, 1);
	assert.equal(r.calls.length, 2);
	assert.equal(
		r.stderr,
		"claude plugin marketplace update equip failed (exit 4).\n",
	);
});

test("a failed install exits 1 and names it", () => {
	const r = install({ FAIL_INSTALL: "3" });
	assert.equal(r.status, 1);
	assert.equal(
		r.stderr,
		"claude plugin install equip@equip failed (exit 3).\n",
	);
});

test("without claude on PATH, it names Claude Code and exits 1", () => {
	const r = install({}, false);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /needs Claude Code.*code\.claude\.com/);
});
