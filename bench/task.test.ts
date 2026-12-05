import assert from "node:assert";
import { test } from "node:test";
import {
	addedLines,
	goldCheck,
	goldTable,
	parseResults,
	parseTask,
	selectTests,
	splitPatch,
} from "./task";

const task = {
	id: "actual-1",
	source: "actual",
	repo: "actualbudget/actual",
	base_commit: "abc",
	problem_statement: "Fix it",
	gold_patch: "diff --git a/x b/x\n",
	test_patch: "diff --git a/x.test.ts b/x.test.ts\n",
	fail_to_pass: ["x.test.ts::adds"],
	pass_to_pass: [],
	test_cmd: "yarn vitest run x.test.ts",
	image: "orca-bench/actual:abc",
	scored: true,
};

test("a manifest with every field parses, and one missing a field or with an unknown source is refused", () => {
	assert.deepStrictEqual(parseTask(task), task);
	const { test_cmd: _, ...noCmd } = task;
	assert.throws(() => parseTask(noCmd), /test_cmd/);
	assert.throws(() => parseTask({ ...task, source: "github" }), /source/);
	assert.throws(() => parseTask({ ...task, fail_to_pass: [] }), /fail_to_pass/);
});

const fileDiff = (path: string, body = "@@ -1 +1 @@\n-a\n+b\n") =>
	`diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${body}`;

test("a PR diff splits into source and test patches by file path", () => {
	const src = fileDiff("packages/loot-core/src/server/api.ts");
	const notes = fileDiff("upcoming-release-notes/fix.md");
	const ts = fileDiff("packages/loot-core/src/server/api.test.ts");
	const js = fileDiff("packages/sync-server/src/app-admin.test.js");
	assert.deepStrictEqual(splitPatch(src + ts + notes + js), {
		source: src + notes,
		test: ts + js,
	});
	assert.deepStrictEqual(splitPatch(""), { source: "", test: "" });
});

test("added lines are numbered as in the new file, per file", () => {
	const patch =
		fileDiff(
			"a.test.ts",
			"@@ -1,3 +1,4 @@\n x\n+y\n x\n-z\n+w\n@@ -10,1 +11,2 @@\n x\n+v\n",
		) + fileDiff("b.test.ts", "@@ -0,0 +1,2 @@\n+p\n+q\n");
	assert.deepStrictEqual(
		addedLines(patch),
		new Map([
			["a.test.ts", new Set([2, 4, 12])],
			["b.test.ts", new Set([1, 2])],
		]),
	);
});

test("pytest -rA summary lines give each test's outcome, xfail counting as a pass", () => {
	const log = [
		"tests/t.py::test_a PASSED",
		"=== short test summary info ===",
		"PASSED tests/t.py::test_a",
		"FAILED tests/t.py::test_b - AssertionError: x",
		"XFAIL tests/t.py::test_c",
		"ERROR tests/t.py::test_d",
		"=== 1 failed ===",
	].join("\n");
	assert.deepStrictEqual(parseResults("swe-rebench", log), [
		{ name: "tests/t.py::test_a", passed: true },
		{ name: "tests/t.py::test_b", passed: false },
		{ name: "tests/t.py::test_c", passed: true },
		{ name: "tests/t.py::test_d", passed: false },
	]);
});

test("vitest JSON gives names relative to the repo, with the test's line", () => {
	const json = {
		numTotalTests: 2,
		testResults: [
			{
				name: "/repo/packages/p/src/a.test.ts",
				assertionResults: [
					{
						ancestorTitles: ["api", "names"],
						title: "finds $x",
						status: "passed",
						location: { line: 7, column: 3 },
					},
					{
						ancestorTitles: [],
						title: "fails",
						status: "failed",
						location: { line: 20, column: 1 },
					},
				],
			},
		],
	};
	const log = `yarn noise\n${JSON.stringify(json)}\n`;
	assert.deepStrictEqual(parseResults("actual", log), [
		{
			name: "packages/p/src/a.test.ts::api > names > finds $x",
			passed: true,
			file: "packages/p/src/a.test.ts",
			line: 7,
		},
		{
			name: "packages/p/src/a.test.ts::fails",
			passed: false,
			file: "packages/p/src/a.test.ts",
			line: 20,
		},
	]);
	assert.deepStrictEqual(
		parseResults("actual", "no json, the run crashed"),
		[],
	);
});

const r = (name: string, passed: boolean, line?: number) => ({
	name: `a.test.ts::${name}`,
	passed,
	file: "a.test.ts",
	line,
});

test("fail_to_pass is the tests the PR adds or changes that fail before and pass after; pass_to_pass passes both", () => {
	const added = new Map([["a.test.ts", new Set([10, 11, 20, 30])]]);
	const before = [
		r("old", true, 1),
		r("guard", true, 20),
		r("broken", false, 40),
	];
	const after = [
		r("old", true, 1),
		r("new", true, 10),
		r("guard", true, 20),
		r("new but flaky", false, 30),
		r("broken", false, 40),
	];
	assert.deepStrictEqual(selectTests(added, before, after), {
		fail_to_pass: ["a.test.ts::new"],
		pass_to_pass: ["a.test.ts::old", "a.test.ts::guard"],
	});
});

test("the gold check needs fail_to_pass failing and pass_to_pass passing before, and all passing after", () => {
	const t = {
		fail_to_pass: ["a.test.ts::new"],
		pass_to_pass: ["a.test.ts::old"],
	};
	const good = {
		before: [r("old", true)],
		after: [r("old", true), r("new", true)],
	};
	assert.deepStrictEqual(goldCheck(t, good.before, good.after), {
		before: true,
		after: true,
	});
	// A crashed run reports no tests: that is not a valid "before" fail.
	assert.deepStrictEqual(goldCheck(t, [], good.after), {
		before: false,
		after: true,
	});
	assert.deepStrictEqual(
		goldCheck(t, [r("old", true), r("new", true)], [r("old", true)]),
		{
			before: false,
			after: false,
		},
	);
});

test("the gold table shows each task's before and after check and its time, and fails if any task fails", () => {
	const { text, ok } = goldTable([
		{
			id: "actual-9852",
			source: "actual",
			before: true,
			after: true,
			seconds: 12.34,
		},
		{
			id: "tox-dev__tox-3931",
			source: "swe-rebench",
			before: false,
			after: true,
			seconds: 80,
		},
	]);
	assert.strictEqual(
		text,
		[
			"task               source       before  after  seconds  gold",
			"actual-9852        actual       ok      ok     12.3     pass",
			"tox-dev__tox-3931  swe-rebench  WRONG   ok     80.0     FAIL",
		].join("\n"),
	);
	assert.strictEqual(ok, false);
	assert.strictEqual(goldTable([]).ok, true);
});
