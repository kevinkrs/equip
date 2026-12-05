import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchMarker, checkUsage, PILOT, pilotGates, pilotPlan } from "./pilot";
import { CSV_HEADER } from "./run";
import type { Task } from "./task";

const tmp = mkdtempSync(join(tmpdir(), "orca-pilot-"));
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

test("the pilot plans every pilot arm on every task once, plus 2 more reps of arm A on the spread task", () => {
	const tasks = ["actual-9576", "actual-9613", "tox"].map(task);
	const p = pilotPlan(tasks);
	assert.equal(p.cells.length, 11);
	assert.deepEqual(
		p.cells
			.filter((c) => c.t.id === "actual-9576" && c.arm === "A")
			.map((c) => c.rep),
		[1, 2, 3],
	);
	assert.ok(!p.cells.some((c) => c.arm === "C"));
	assert.equal(
		p.text,
		"plan: 3 tasks × 3 arms (A, A-light, B) × 1 rep = 9, + 2 extra reps of A on actual-9576 = 11 runs",
	);
});

test("a task filter without the spread task plans no extra reps", () => {
	const p = pilotPlan([task("tox")]);
	assert.equal(p.cells.length, 3);
	assert.match(p.text, /\+ 0 extra reps .* = 3 runs$/);
});

test("the spread task is a scored Actual task, not the known-easy 9710 or 9806", () => {
	assert.match(PILOT.spread.task, /^actual-/);
	assert.ok(!["actual-9710", "actual-9806"].includes(PILOT.spread.task));
});

const usageFile = (pct: unknown) => {
	const f = join(tmp, `usage-${String(pct)}.json`);
	writeFileSync(
		f,
		JSON.stringify({ seven_day_pct: pct, updated_at: "2026-12-05T18:24:38Z" }),
	);
	return f;
};

test("the usage guard passes under 30% and refuses at and over 30%", () => {
	const under = checkUsage(usageFile(29), false);
	assert.equal(under.ok, true);
	assert.match(under.text, /seven_day_pct 29 .*2026-12-05T18:24:38Z/);
	assert.equal(checkUsage(usageFile(30), false).ok, false);
	assert.equal(checkUsage(usageFile(31), false).ok, false);
	assert.match(checkUsage(usageFile(31), false).text, /31.*--force/);
});

test("the usage guard refuses a missing path, a missing file, a broken file or no number", () => {
	const broken = join(tmp, "broken.json");
	writeFileSync(broken, "{");
	for (const path of [
		undefined,
		join(tmp, "nope.json"),
		broken,
		usageFile(null),
		usageFile("12"),
	])
		assert.equal(checkUsage(path, false).ok, false, String(path));
	assert.match(checkUsage(undefined, false).text, /BENCH_USAGE_FILE/);
});

test("--force passes the usage guard over 30% and with no file, and says so", () => {
	const over = checkUsage(usageFile(31), true);
	assert.equal(over.ok, true);
	assert.match(over.text, /31.*forced/);
	assert.equal(checkUsage(join(tmp, "nope.json"), true).ok, true);
});

const csv = [
	CSV_HEADER,
	"r,actual-9576,actual,true,false,A,1,claude-sonnet-5-5,true,100,10,1000,50,1.2,9,60.0,0",
	"r,actual-9576,actual,true,false,A-light,1,claude-haiku-5-5,false,50,5,500,20,0.2,4,30.0,0",
	"r,actual-9576,actual,true,false,B,1,claude-sonnet-5-5,true,100,10,1000,50,1.4,9,70.0,0",
	"r,actual-9576,actual,true,false,A,2,claude-sonnet-5-5,false,200,20,2000,100,1.8,12,90.0,0",
	"r,actual-9576,actual,true,false,A,3,claude-sonnet-5-5,true,150,15,1500,75,1.5,10,75.5,0",
	"r,tox,swe-rebench,false,false,A,1,claude-sonnet-5-5,false,,,,,,,,-1",
].join("\n");
const gold = [
	{
		id: "actual-9576",
		source: "actual" as const,
		before: true,
		after: true,
		seconds: 1,
	},
	{
		id: "tox",
		source: "swe-rebench" as const,
		before: true,
		after: true,
		seconds: 2,
	},
];

test("the gate summary prints gold, tokens with skips, the spread of the 3 identical runs and cost per arm", () => {
	const g = pilotGates({
		gold,
		tokens: {
			ok: true,
			text: "actual-9576 A 1: input 100 vs 100 (0.0%)\nSKIP tox/A/1: timed out, no modelUsage",
		},
		csv,
	});
	assert.equal(g.ok, true);
	assert.equal(
		g.text,
		[
			"1. gold: pass (actual-9576 pass, tox pass)",
			"2. tokens within 2%: pass",
			"   SKIP tox/A/1: timed out, no modelUsage",
			"3. spread, A on actual-9576 × 3: resolved 2/3, cost $1.2000 to $1.8000, tokens 1160 to 2320, wall 60.0 s to 90.0 s",
			"4. cost per run: A mean $1.5000 total $4.5000 (3 of 4 runs with a cost); A-light mean $0.2000 total $0.2000 (1 of 1 runs with a cost); B mean $1.4000 total $1.4000 (1 of 1 runs with a cost)",
		].join("\n"),
	);
});

test("a gold or tokens failure fails the summary and lists the failures", () => {
	const tokens = { ok: false, text: "x\nFAIL actual-9576/A/1: input off" };
	const g = pilotGates({ gold, tokens, csv });
	assert.equal(g.ok, false);
	assert.match(
		g.text,
		/2\. tokens within 2%: FAIL\n {3}FAIL actual-9576\/A\/1: input off/,
	);
	const bad = pilotGates({
		gold: [{ ...gold[0], after: false }],
		tokens: { ok: true, text: "" },
		csv,
	});
	assert.equal(bad.ok, false);
	assert.match(bad.text, /^1\. gold: FAIL \(actual-9576 FAIL\)/);
});

// A stand-in for benchRun: it plays the fake claude, reading the nonce from the appended file.
const fakeRun =
	(echo: boolean) =>
	async (o: { tasks: Task[]; arms: string[]; armBFile?: string }) => {
		const appended = readFileSync(o.armBFile as string, "utf8");
		const nonce = appended.match(/answer with exactly: (\S+)/)?.[1];
		const runDir = mkdtempSync(join(tmp, "run-"));
		const dir = join(runDir, o.tasks[0].id, o.arms[0], "1");
		mkdirSync(dir, { recursive: true });
		const answer = `${o.tasks[0].problem_statement} -> ${echo ? nonce : "no idea"}`;
		writeFileSync(
			join(dir, "result.json"),
			JSON.stringify({ result: answer, total_cost_usd: 0.001 }),
		);
		return runDir;
	};

test("the marker passes when the reply holds the nonce from the appended arm B file, and records it", async () => {
	const armB = join(tmp, "arm-b.md");
	writeFileSync(armB, "Plan first.\n");
	const m = await benchMarker({
		task: task("actual-9576"),
		armBFile: armB,
		run: fakeRun(true),
	});
	assert.equal(m.pass, true);
	assert.match(m.nonce, /^[0-9a-f]{16}$/);
	assert.equal(m.result, `What is the run marker? -> ${m.nonce}`);
	const record = JSON.parse(
		readFileSync(join(m.runDir, "marker", "marker.json"), "utf8"),
	);
	assert.deepEqual(
		{ ...record, nonce: "n", result: "r" },
		{
			nonce: "n",
			result: "r",
			total_cost_usd: 0.001,
			pass: true,
			task: "actual-9576",
			model: "claude-haiku-5-5",
		},
	);
});

test("the marker fails when the reply lacks the nonce", async () => {
	const armB = join(tmp, "arm-b.md");
	writeFileSync(armB, "Plan first.\n");
	const m = await benchMarker({
		task: task("actual-9576"),
		armBFile: armB,
		run: fakeRun(false),
	});
	assert.equal(m.pass, false);
});
