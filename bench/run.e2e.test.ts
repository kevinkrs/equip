import assert from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pkg, setupOf } from "#/executor/fixtures";
import { benchRun, equipStarts } from "./run";
import { loadTasks } from "./task";

// Docker, the sandbox and the task image: run with BENCH_E2E=1 bun test bench/run.e2e.test.ts.
test("bench run with a fake claude that applies the gold patch resolves the task and records the run", {
	skip: !process.env.BENCH_E2E,
	timeout: 15 * 60_000,
}, async () => {
	const task = loadTasks().find((t) => t.id === "actual-9576");
	assert.ok(task);
	const fake = join(mkdtempSync(join(tmpdir(), "equip-fake-")), "claude");
	writeFileSync(
		fake,
		`${readFileSync(fileURLToPath(new URL("fake-claude.sh", import.meta.url)), "utf8")}__PATCH__ ${task.id}\n${task.gold_patch}`,
	);
	chmodSync(fake, 0o755);
	const runDir = await benchRun({
		arms: ["A"],
		tasks: [task],
		reps: 1,
		timeout: 300,
		claudeBin: fake,
	});
	const [, row] = readFileSync(join(runDir, "results.csv"), "utf8")
		.trim()
		.split("\n");
	const cells = row.split(",");
	// Tokens and cost come from the collector, so they include the fake's permission-classifier
	// event (999 of each), which modelUsage leaves out; the cross-check compares without it.
	assert.deepEqual(
		[...cells.slice(1, 15), cells[16], cells[17]],
		[
			"actual-9576",
			"actual",
			"true",
			"false",
			"A",
			"1",
			"claude-sonnet-5-5",
			"true",
			"2299",
			"1349",
			"5999",
			"1799",
			"0.023185",
			"3",
			"0",
			"ok",
		],
	);
	const record = JSON.parse(
		readFileSync(join(runDir, "actual-9576/A/1/record.json"), "utf8"),
	);
	assert.deepEqual(Object.keys(record).sort(), [
		"argv",
		"arm",
		"arm_file",
		"claude_bin",
		"cli_version",
		"collector",
		"credential_env",
		"credential_seen",
		"env",
		"equip",
		"exit_code",
		"grading",
		"heavy",
		"images",
		"max_turns",
		"model",
		"rep",
		"run_id",
		"session_id",
		"task",
		"timeout_seconds",
		"timestamp",
		"wall_seconds",
	]);
	assert.deepEqual(record.credential_env, []);
	assert.equal(record.grading.resolved, true);
	assert.equal(record.cli_version, "2.1.337 (Claude Code)");
});

// Arm D through the same sandbox: the compiled equip binary in the task container, the setup seam
// instead of a paid triage, and the fake claude applying the gold patch under equip run.
test("bench run arm D with the setup seam runs equip in the container, resolves the task and prices it from the collector", {
	skip: !process.env.BENCH_E2E,
	timeout: 20 * 60_000,
}, async () => {
	const task = loadTasks().find((t) => t.id === "actual-9576");
	assert.ok(task);
	const dir = mkdtempSync(join(tmpdir(), "equip-fake-"));
	const fake = join(dir, "claude");
	writeFileSync(
		fake,
		`${readFileSync(fileURLToPath(new URL("fake-claude.sh", import.meta.url)), "utf8")}__PATCH__ ${task.id}\n${task.gold_patch}`,
	);
	chmodSync(fake, 0o755);
	const setup = join(dir, "setup.json");
	writeFileSync(setup, JSON.stringify(setupOf([pkg("fix", 2)])));
	const runDir = await benchRun({
		arms: ["D"],
		tasks: [task],
		reps: 1,
		timeout: 600,
		claudeBin: fake,
		setup,
		// The compiled equip must not load a .env from the task repo it runs in.
		dotenv: "EQUIP_REPO=/nonexistent\n",
	});
	const [header, row] = readFileSync(join(runDir, "results.csv"), "utf8")
		.trim()
		.split("\n");
	const cells = Object.fromEntries(
		row.split(",").map((v, i) => [header.split(",")[i], v]),
	);
	assert.equal(cells.arm, "D");
	assert.equal(cells.resolved, "true");
	assert.equal(cells.exit_code, "0");
	// Three processes (work, test, review), each posting the fake's three api_request events.
	assert.equal(cells.input_tokens, String(3 * (1200 + 100 + 999)));
	assert.ok(Number(cells.total_cost_usd) > 0);
	const record = JSON.parse(
		readFileSync(join(runDir, "actual-9576/D/1/record.json"), "utf8"),
	);
	assert.equal(record.equip.setup.seam, true);
	assert.equal(record.equip.web_search, "off");
	assert.deepEqual(
		record.equip.steps.map((s: { name: string }) => s.name),
		["run"],
	);
	assert.equal(record.equip.in_container.num_turns, 9);
	assert.equal(record.collector.requests, 9);
	assert.equal(cells.cross_check, "ok");
	const patch = readFileSync(
		join(runDir, "actual-9576/D/1/model.patch"),
		"utf8",
	);
	assert.ok(!patch.includes(".equip/"));
});

// The compiled binary starts in one image of each source: arm64 for Actual, amd64 for SWE-rebench.
test("the compiled equip binary prints its usage inside an Actual and a SWE-rebench task image", {
	skip: !process.env.BENCH_E2E,
	timeout: 20 * 60_000,
}, () => {
	for (const id of ["actual-9576", "agronholm__anyio-1134"]) {
		const t = loadTasks().find((x) => x.id === id);
		assert.ok(t);
		const r = equipStarts(t);
		assert.equal(r.code, 2, `${id}: ${r.err}`);
		assert.match(r.err, /^Usage: equip init/m, id);
	}
});

// A real triage with a made-up key: free, and it proves the compiled binary reaches
// api.anthropic.com through the sandbox proxy (a 401), rather than failing to bundle or connect.
test("compiled equip triage reaches the API through the proxy", {
	skip:
		!process.env.BENCH_E2E || process.env.BENCH_CREDENTIAL !== "sk-ant-bogus",
	timeout: 20 * 60_000,
}, async () => {
	const task = loadTasks().find((t) => t.id === "actual-9576");
	assert.ok(task);
	const runDir = await benchRun({
		arms: ["D"],
		tasks: [task],
		reps: 1,
		timeout: 300,
	});
	const cell = join(runDir, "actual-9576/D/1");
	const record = JSON.parse(readFileSync(join(cell, "record.json"), "utf8"));
	assert.deepEqual(
		record.equip.steps.map((s: { name: string }) => s.name),
		["triage"],
	);
	assert.notEqual(record.equip.steps[0].exit_code, 0);
	const err = readFileSync(join(cell, "triage.stderr.log"), "utf8");
	assert.match(err, /401|authentication_error|invalid x-api-key/i, err);
	assert.doesNotMatch(
		err,
		/ENOTFOUND|ECONNREFUSED|Cannot find (module|package)/,
		err,
	);
});
