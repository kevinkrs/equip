import assert from "node:assert";
import { test } from "node:test";
import { ARMS, CSV_COLUMNS, csvLine, planArm } from "./run";
import type { Task } from "./task";

const task: Task = {
	id: "actual-1",
	source: "actual",
	repo: "actualbudget/actual",
	base_commit: "abc",
	problem_statement: "Fix the totals",
	gold_patch: "",
	test_patch: "",
	fail_to_pass: ["x"],
	pass_to_pass: [],
	test_cmd: "true",
	image: "orca-bench/actual:abc",
	scored: true,
};
const run = {
	task,
	rep: 2,
	runId: "r1",
	cwd: "/repo",
	maxTurns: 100,
	armPrompt: "Plan first.",
};

test("arms pin their models, and only B appends a prompt", () => {
	assert.deepEqual(
		Object.fromEntries(Object.entries(ARMS).map(([k, a]) => [k, a.model])),
		{
			A: "claude-sonnet-5-5",
			"A-light": "claude-haiku-5-5",
			B: "claude-sonnet-5-5",
			C: "claude-fable-5-2",
		},
	);
	const b = planArm({ ...run, arm: "B" });
	const file = b.argv[b.argv.indexOf("--append-system-prompt-file") + 1];
	assert.equal(b.files[file], "Plan first.\n");
	for (const arm of ["A", "A-light", "C"]) {
		const p = planArm({ ...run, arm });
		assert.ok(!p.argv.includes("--append-system-prompt-file"), arm);
		assert.equal(p.argv[p.argv.indexOf("--model") + 1], ARMS[arm].model);
	}
});

test("arm B without its prompt file, or an unknown arm, is refused", () => {
	assert.throws(
		() => planArm({ ...run, arm: "B", armPrompt: null }),
		/arm B needs/,
	);
	assert.throws(() => planArm({ ...run, arm: "D" }), /unknown arm D/);
});

test("a run plan sends the problem statement on stdin, caps turns, and tags telemetry by run, arm, task and rep", () => {
	const p = planArm({ ...run, arm: "A-light" });
	assert.equal(p.stdin, "Fix the totals");
	assert.equal(p.cwd, "/repo");
	assert.equal(p.argv[p.argv.indexOf("--max-turns") + 1], "100");
	assert.equal(
		p.env.OTEL_RESOURCE_ATTRIBUTES,
		"bench.run_id=r1,bench.arm=A-light,bench.task=actual-1,bench.rep=2",
	);
	assert.match(p.env.CLAUDE_CONFIG_DIR, /^\/home\/agent\//);
});

test("a CSV row follows the column order, with known_easy false unless the manifest says so", () => {
	assert.deepEqual(CSV_COLUMNS, [
		"run_id",
		"task",
		"source",
		"scored",
		"known_easy",
		"arm",
		"rep",
		"model",
		"resolved",
		"input_tokens",
		"output_tokens",
		"cache_read_tokens",
		"cache_write_tokens",
		"total_cost_usd",
		"num_turns",
		"wall_seconds",
		"exit_code",
	]);
	const row = {
		run_id: "r1",
		task,
		arm: "A",
		rep: 1,
		resolved: true,
		result: {
			total_cost_usd: 0.5,
			num_turns: 7,
			modelUsage: {
				"claude-sonnet-5-5": {
					inputTokens: 10,
					outputTokens: 20,
					cacheReadInputTokens: 30,
					cacheCreationInputTokens: 40,
				},
				"claude-haiku-5-5": {
					inputTokens: 1,
					outputTokens: 2,
					cacheReadInputTokens: 3,
					cacheCreationInputTokens: 4,
				},
			},
		},
		wall_seconds: 12.345,
		exit_code: 0,
	};
	assert.equal(
		csvLine(row),
		"r1,actual-1,actual,true,false,A,1,claude-sonnet-5-5,true,11,22,33,44,0.5,7,12.3,0",
	);
	assert.equal(
		csvLine({ ...row, task: { ...task, known_easy: true }, result: undefined }),
		"r1,actual-1,actual,true,true,A,1,claude-sonnet-5-5,true,,,,,,,12.3,0",
	);
});
