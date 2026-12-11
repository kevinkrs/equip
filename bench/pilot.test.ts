import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkUsage,
	MARKER_TASK,
	markerPass,
	PILOT,
	pilotGates,
	pilotPlan,
} from "./pilot";
import { CSV_HEADER } from "./run";
import type { Task } from "./task";

const tmp = mkdtempSync(join(tmpdir(), "equip-pilot-"));
const task = (id: string): Task => ({
	id,
	source: "actual",
	repo: "actualbudget/actual",
	base_commit: "abc",
	problem_statement: "Fix it",
	gold_patch: "",
	test_patch: "",
	fail_to_pass: ["t"],
	pass_to_pass: [],
	test_cmd: "true",
	image: "img",
	scored: true,
});

test("the pilot plan counts every pilot arm on every task once, plus 2 more reps of arm A on the spread task", () => {
	assert.equal(
		pilotPlan(["actual-9576", "actual-9613", "tox"].map(task)),
		"plan: 3 tasks × 3 arms (A, A-light, B) × 1 rep = 9, + 2 extra reps of A on actual-9576 = 11 runs",
	);
	assert.equal(
		pilotPlan([task("tox")]),
		"plan: 1 tasks × 3 arms (A, A-light, B) × 1 rep = 3, + 0 extra reps of A on actual-9576 = 3 runs",
	);
});

test("the spread and marker tasks are scored Actual tasks, not the known-easy 9710 or 9806", () => {
	for (const id of [PILOT.spread.task, MARKER_TASK]) {
		assert.match(id, /^actual-/);
		assert.ok(!["actual-9710", "actual-9806"].includes(id));
	}
});

const NOW = Date.parse("2026-12-05T20:00:00Z");
const usageFile = (
	pct: unknown,
	updated_at: unknown = "2026-12-05T18:24:38Z",
) => {
	const f = join(tmp, `usage-${Math.random()}.json`);
	writeFileSync(f, JSON.stringify({ seven_day_pct: pct, updated_at }));
	return f;
};

test("the usage guard passes under 30% and refuses at and over 30%, printing the value and its age", () => {
	const under = checkUsage(usageFile(29), false, NOW);
	assert.deepEqual(under, {
		ok: true,
		text: "usage: seven_day_pct 29, updated 1.6 h ago, under 30",
	});
	assert.equal(checkUsage(usageFile(30), false, NOW).ok, false);
	const over = checkUsage(usageFile(31), false, NOW);
	assert.equal(over.ok, false);
	assert.match(over.text, /seven_day_pct 31, updated 1\.6 h ago.*--force/);
});

test("the usage guard refuses a missing path or file, a broken file, a missing or negative number", () => {
	const broken = join(tmp, "broken.json");
	writeFileSync(broken, "{");
	for (const path of [
		undefined,
		join(tmp, "nope.json"),
		broken,
		usageFile(null),
		usageFile("12"),
		usageFile(-1),
	])
		assert.equal(checkUsage(path, false, NOW).ok, false, String(path));
	assert.match(checkUsage(undefined, false, NOW).text, /BENCH_USAGE_FILE/);
});

test("the usage guard refuses an updated_at that is missing, no date, in the future, or 6 h old or more", () => {
	// A local time written as UTC, an hour ahead; 4 minutes ahead is clock skew.
	const ahead = checkUsage(usageFile(5, "2026-12-05T21:00:00Z"), false, NOW);
	assert.equal(ahead.ok, false);
	assert.match(ahead.text, /updated_at 2026-12-05T21:00:00Z is in the future/);
	assert.equal(
		checkUsage(usageFile(5, "2026-12-05T20:04:00Z"), false, NOW).ok,
		true,
	);
	const noDate = join(tmp, "no-date.json");
	writeFileSync(noDate, '{"seven_day_pct": 5}');
	assert.match(checkUsage(noDate, false, NOW).text, /updated_at.*refused/);
	for (const at of ["yesterday", "2026-12-05T14:00:00Z"])
		assert.equal(checkUsage(usageFile(5, at), false, NOW).ok, false, at);
	assert.match(
		checkUsage(usageFile(5, "2026-12-05T13:00:00Z"), false, NOW).text,
		/updated 7\.0 h ago, 6 h or more/,
	);
});

test("--force passes the usage guard over 30%, stale, or with no file, and says so", () => {
	const over = checkUsage(usageFile(31), true, NOW);
	assert.equal(over.ok, true);
	assert.match(over.text, /31.*forced/);
	assert.equal(checkUsage(join(tmp, "nope.json"), true, NOW).ok, true);
	assert.equal(
		checkUsage(usageFile(5, "2026-12-01T00:00:00Z"), true, NOW).ok,
		true,
	);
});

const row = (task: string, arm: string, rep: number, cells: string) =>
	`r,${task},actual,true,false,${arm},${rep},m,${cells}`;
const csv = [
	CSV_HEADER,
	row("actual-9576", "A", 1, "true,100,10,1000,50,1.2,9,60.0,0"),
	row("actual-9576", "A-light", 1, "false,50,5,500,20,0.2,4,30.0,0"),
	row("actual-9576", "B", 1, "true,100,10,1000,50,1.4,9,70.0,0"),
	row("tox", "A", 1, "false,,,,,,,,-1"),
	row("tox", "B", 1, "false,100,10,1000,50,1.6,9,70.0,0"),
	row("actual-9576", "A", 2, "false,200,20,2000,100,1.8,12,90.0,0"),
	row("actual-9576", "A", 3, "true,150,15,1500,75,1.5,10,75.5,0"),
].join("\n");
const skipped = {
	ok: true,
	text: "actual-9576 A 1: input 100 vs 100 (0.0%)\nSKIP tox/A/1: timed out, no modelUsage",
};

test("the gate summary prints gold, tokens with skips, the spread of the 3 identical runs and rep-1 cost per arm", () => {
	const g = pilotGates({ tasks: 2, tokens: skipped, csv });
	assert.equal(g.ok, true);
	assert.equal(
		g.text,
		[
			"1. gold: pass (2 tasks)",
			"2. tokens within 2%: pass",
			"   SKIP tox/A/1: timed out, no modelUsage",
			"3. spread, A on actual-9576: pass (3 of 3 runs with a cost), resolved 2/3, cost $1.2000 to $1.8000, tokens 1160 to 2320, wall 60.0 s to 90.0 s",
			"4. cost per run (rep 1): A mean $1.2000 total $1.2000 (1 of 2 runs with a cost); A-light mean $0.2000 total $0.2000 (1 of 1 runs with a cost); B mean $1.5000 total $3.0000 (2 of 2 runs with a cost)",
		].join("\n"),
	);
});

test("a tokens failure fails the summary and lists the failures", () => {
	const tokens = { ok: false, text: "x\nFAIL actual-9576/A/1: input off" };
	const g = pilotGates({ tasks: 2, tokens, csv });
	assert.equal(g.ok, false);
	assert.match(
		g.text,
		/2\. tokens within 2%: FAIL\n {3}FAIL actual-9576\/A\/1: input off/,
	);
});

test("a spread with fewer than 3 runs with a cost fails, as when --tasks leaves out the spread task", () => {
	const lines = csv.split("\n");
	const noSpread = lines.filter((l) => !l.includes("actual-9576")).join("\n");
	const g = pilotGates({ tasks: 1, tokens: skipped, csv: noSpread });
	assert.equal(g.ok, false);
	assert.match(
		g.text,
		/^3\. spread, A on actual-9576: FAIL \(0 of 3 runs with a cost\), resolved 0\/0, cost none/m,
	);
	const broken = lines
		.map((l) =>
			l.includes(",A,2,") ? row("actual-9576", "A", 2, "false,,,,,,,,-1") : l,
		)
		.join("\n");
	const b = pilotGates({ tasks: 2, tokens: skipped, csv: broken });
	assert.equal(b.ok, false);
	assert.match(b.text, /3\. spread, A on actual-9576: FAIL \(2 of 3 runs/);
});

test("the marker passes only with the nonce in the result of a one-turn run", () => {
	const nonce = "90c0c428a9421274";
	assert.equal(markerPass(nonce, { result: nonce, num_turns: 1 }), true);
	assert.equal(
		markerPass(nonce, { result: `The marker is ${nonce}.`, num_turns: 1 }),
		true,
	);
	// A tool turn could have read the prompt file in the container instead.
	assert.equal(markerPass(nonce, { result: nonce, num_turns: 2 }), false);
	assert.equal(markerPass(nonce, { result: "fake", num_turns: 1 }), false);
	assert.equal(markerPass(nonce, { result: nonce }), false);
	assert.equal(markerPass(nonce, undefined), false);
});
