import assert from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { benchRun } from "./run";
import { loadTasks } from "./task";

// Docker, the sandbox and the task image: run with BENCH_E2E=1 bun test bench/run.e2e.test.ts.
test("bench run with a fake claude that applies the gold patch resolves the task and records the run", {
	skip: !process.env.BENCH_E2E,
	timeout: 15 * 60_000,
}, async () => {
	const task = loadTasks().find((t) => t.id === "actual-9576");
	assert.ok(task);
	const fake = join(mkdtempSync(join(tmpdir(), "orca-fake-")), "claude");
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
	assert.deepEqual(
		[...cells.slice(1, 15), cells[16]],
		[
			"actual-9576",
			"actual",
			"true",
			"false",
			"A",
			"1",
			"claude-sonnet-5-5",
			"true",
			"1300",
			"350",
			"5000",
			"800",
			"0.0123",
			"3",
			"0",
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
		"credential_env",
		"credential_seen",
		"env",
		"exit_code",
		"grading",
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
