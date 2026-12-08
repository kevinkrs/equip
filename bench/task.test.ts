import assert from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	EPICS_DIR,
	goldCheck,
	goldTable,
	isExcluded,
	loadTasks,
	parseJunit,
	parseResults,
	resolved,
	selectTests,
	splitPatch,
	TaskSchema,
	taskImage,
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
	assert.deepStrictEqual(TaskSchema.parse(task), task);
	const { test_cmd: _, ...noCmd } = task;
	assert.throws(() => TaskSchema.parse(noCmd), /test_cmd/);
	assert.throws(
		() => TaskSchema.parse({ ...task, source: "github" }),
		/source/,
	);
	assert.throws(
		() => TaskSchema.parse({ ...task, fail_to_pass: [] }),
		/fail_to_pass/,
	);
});

test("an Actual task id must be actual-<PR number>, so the exclusion check can't be bypassed", () => {
	for (const id of ["9844", "actual-09844", "actual-9844b", "actual-0"])
		assert.throws(() => TaskSchema.parse({ ...task, id }), /id/, id);
	assert.doesNotThrow(() =>
		TaskSchema.parse({ ...task, id: "tox-dev__tox-1", source: "swe-rebench" }),
	);
});

test("loadTasks refuses a ticket-ladder PR, and an actualbudget/actual task that isn't an Actual source", () => {
	assert.ok(isExcluded("actual-9844"));
	assert.ok(!isExcluded("actual-9852"));
	const refuse = (manifest: object, error: RegExp) => {
		const dir = mkdtempSync(join(tmpdir(), "bench-tasks-"));
		try {
			writeFileSync(join(dir, "t.json"), JSON.stringify(manifest));
			assert.throws(() => loadTasks(dir), error);
		} finally {
			rmSync(dir, { recursive: true });
		}
	};
	refuse({ ...task, id: "actual-9844" }, /actual-9844.*ticket-ladder/);
	refuse(
		{ ...task, id: "actualbudget__actual-9844", source: "swe-rebench" },
		/actualbudget\/actual/,
	);
});

test("the task module loads from a checkout path with a space", async () => {
	const here = fileURLToPath(new URL(".", import.meta.url));
	// Under the repo's gitignored .bench/, so the copy still resolves zod from node_modules.
	const root = join(here, "..", ".bench", "path with space");
	try {
		mkdirSync(join(root, "tasks"), { recursive: true });
		cpSync(join(here, "task.ts"), join(root, "task.ts"));
		cpSync(
			join(here, "tasks", "excluded.json"),
			join(root, "tasks", "excluded.json"),
		);
		const copy = await import(join(root, "task.ts"));
		assert.deepStrictEqual(copy.loadTasks(), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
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

test("snapshots and mocks go into the test patch", () => {
	const src = fileDiff("src/a.ts");
	const snap = fileDiff("src/__snapshots__/a.test.ts.snap");
	const mock = fileDiff("src/__mocks__/fs.ts");
	const loose = fileDiff("src/a.snap");
	assert.deepStrictEqual(splitPatch(src + snap + mock + loose), {
		source: src,
		test: snap + mock + loose,
	});
});

const binaryDiff = (path: string, body: string) =>
	`diff --git a/${path} b/${path}\nindex 1..2 100644\n${body}`;

test("binary e2e snapshots are dropped from both patches", () => {
	const src = fileDiff("packages/desktop-client/src/a.ts");
	const dir = "packages/desktop-client/e2e/a.test.ts-snapshots";
	const gitBinary = binaryDiff(
		`${dir}/a.png`,
		"GIT binary patch\nliteral 5\nabcde\n",
	);
	const differ = binaryDiff(
		`${dir}/b.png`,
		`Binary files a/${dir}/b.png and b/${dir}/b.png differ\n`,
	);
	assert.deepStrictEqual(splitPatch(src + gitBinary + differ), {
		source: src,
		test: "",
	});
});

test("binary docs images are dropped from both patches", () => {
	const src = fileDiff("packages/desktop-client/src/a.ts");
	const webp = binaryDiff(
		"packages/docs/static/img/a@2x.webp",
		"GIT binary patch\nliteral 5\nabcde\n",
	);
	assert.deepStrictEqual(splitPatch(src + webp), { source: src, test: "" });
});

test("any other binary file fails the split with its path", () => {
	const path = "packages/loot-core/src/mocks/files/data.xlsx";
	const xlsx = binaryDiff(path, "GIT binary patch\nliteral 5\nabcde\n");
	assert.throws(() => splitPatch(fileDiff("src/a.ts") + xlsx, "9481"), {
		message: `#9481: binary file ${path} can't be imported from the PR diff`,
	});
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

test("vitest JSON gives names relative to the repo", () => {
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
					},
					{ ancestorTitles: [], title: "fails", status: "failed" },
				],
			},
		],
	};
	const log = `yarn noise\n${JSON.stringify(json)}\n`;
	assert.deepStrictEqual(parseResults("actual", log), [
		{ name: "packages/p/src/a.test.ts::api > names > finds $x", passed: true },
		{ name: "packages/p/src/a.test.ts::fails", passed: false },
	]);
	assert.deepStrictEqual(
		parseResults("actual", "no json, the run crashed"),
		[],
	);
});

const r = (name: string, passed: boolean) => ({
	name: `a.test.ts::${name}`,
	passed,
});

test("selection refuses a before run with no results, since a crashed run would put every test in fail_to_pass", () => {
	assert.throws(
		() => selectTests([], [r("old", true), r("new", true)]),
		/no results/,
	);
});

test("fail_to_pass is every test that passes after but not before, a body-only edit included; pass_to_pass passes both", () => {
	const before = [r("old", true), r("edited", false), r("broken", false)];
	const after = [
		r("old", true),
		r("edited", true),
		r("new", true),
		r("new but flaky", false),
		r("broken", false),
	];
	assert.deepStrictEqual(selectTests(before, after), {
		fail_to_pass: ["a.test.ts::edited", "a.test.ts::new"],
		pass_to_pass: ["a.test.ts::old"],
	});
});

test("a test with any non-passing result is not passed: a pytest teardown ERROR, or a duplicate vitest name", () => {
	const log = [
		"PASSED tests/t.py::test_a",
		"ERROR tests/t.py::test_a - teardown failed",
		"PASSED tests/t.py::test_b",
	].join("\n");
	assert.deepStrictEqual(
		selectTests(
			[{ name: "tests/t.py::other", passed: false }],
			parseResults("swe-rebench", log),
		).fail_to_pass,
		["tests/t.py::test_b"],
	);
	const dup = [r("same", true), r("same", false)];
	assert.deepStrictEqual(selectTests(dup, dup).pass_to_pass, []);
	assert.deepStrictEqual(
		goldCheck(
			{ fail_to_pass: ["a.test.ts::same"], pass_to_pass: [] },
			[r("same", false)],
			dup,
		).after,
		false,
	);
});

test("a fail_to_pass test missing from the before run is not a valid fail, even with no pass_to_pass", () => {
	const t = { fail_to_pass: ["a.test.ts::new"], pass_to_pass: [] };
	const after = [r("new", true)];
	assert.strictEqual(goldCheck(t, [], after).before, false);
	assert.strictEqual(goldCheck(t, [r("other", false)], after).before, false);
	assert.strictEqual(goldCheck(t, [r("new", false)], after).before, true);
});

test("a collection or import error in the before run fails that file's fail_to_pass tests", () => {
	const after = [{ name: "tests/t.py::test_a[x]", passed: true }];
	const pytest = parseResults(
		"swe-rebench",
		"ERROR tests/t.py - ImportError: cannot import name 'x'",
	);
	const t = { fail_to_pass: ["tests/t.py::test_a[x]"], pass_to_pass: [] };
	assert.strictEqual(goldCheck(t, pytest, after).before, true);
	const vitest = JSON.stringify({
		numTotalTests: 0,
		testResults: [
			{ name: "/repo/p/a.test.ts", status: "failed", assertionResults: [] },
		],
	});
	const v = { fail_to_pass: ["p/a.test.ts::adds"], pass_to_pass: [] };
	const vAfter = [{ name: "p/a.test.ts::adds", passed: true }];
	assert.strictEqual(
		goldCheck(v, parseResults("actual", vitest), vAfter).before,
		true,
	);
	// An error in another file does not count.
	const other = parseResults("swe-rebench", "ERROR tests/other.py - boom");
	assert.strictEqual(goldCheck(t, other, after).before, false);
});

test("the gold check needs fail_to_pass failing and pass_to_pass passing before, and all passing after", () => {
	const t = {
		fail_to_pass: ["a.test.ts::new"],
		pass_to_pass: ["a.test.ts::old"],
	};
	const good = {
		before: [r("old", true), r("new", false)],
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

test("every committed manifest parses, and no Actual task is a ticket-ladder PR", () => {
	const tasks = loadTasks();
	assert.strictEqual(tasks.length, 19);
	for (const t of tasks) {
		assert.ok(!isExcluded(t.id), `${t.id} is on the exclusion list`);
		// Only post-cutoff Actual tasks are scored; SWE-rebench is plumbing only.
		assert.strictEqual(t.scored, t.source === "actual", t.id);
	}
	assert.ok(isExcluded("actual-9844"));
	assert.ok(!isExcluded("actual-9852"));
});

test("every manifest pins its image: Actual by base commit and Dockerfile hash, SWE-rebench by digest", () => {
	for (const t of loadTasks())
		if (t.source === "actual")
			assert.strictEqual(t.image, taskImage("actual", t.base_commit), t.id);
		else assert.match(t.image, /@sha256:[0-9a-f]{64}$/, t.id);
});

test("every epic manifest parses, pins its built image and stays out of the default task list", () => {
	const epics = loadTasks(EPICS_DIR);
	assert.deepStrictEqual(
		epics.map((t) => t.id),
		["actual-8878", "wagtail-14477"],
	);
	for (const t of epics) {
		if (t.source === "swe-rebench") assert.fail(t.id);
		assert.strictEqual(t.image, taskImage(t.source, t.base_commit), t.id);
	}
	assert.ok(!loadTasks().some((t) => t.id === "wagtail-14477"));
});

test("Django's verbose runner gives dotted ids; a docstring line, skips and import failures are read", () => {
	const log = [
		"Found 5 test(s).",
		"test_a (pkg.tests.test_x.TestX.test_a) ... ok",
		"test_b (pkg.tests.test_x.TestX.test_b)",
		"The docstring's first line ... FAIL",
		"test_c (pkg.tests.test_x.TestX.test_c) ... skipped 'no db'",
		"test_d (pkg.tests.test_x.TestX.test_d) ... expected failure",
		"pkg.tests.test_y (unittest.loader._FailedTest.pkg.tests.test_y) ... ERROR",
		"======================================================================",
		"FAIL: test_b (pkg.tests.test_x.TestX.test_b)",
	].join("\n");
	assert.deepStrictEqual(parseResults("wagtail", log), [
		{ name: "pkg.tests.test_x.TestX.test_a", passed: true },
		{ name: "pkg.tests.test_x.TestX.test_b", passed: false },
		{ name: "pkg.tests.test_x.TestX.test_c", passed: false },
		{ name: "pkg.tests.test_x.TestX.test_d", passed: true },
		{ name: "pkg.tests.test_y", passed: false },
	]);
});

test("a pytest junit report (xunit1) gives node ids and outcomes; xfail passes, a failure, error or skip does not", () => {
	const xml = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest">
<testcase classname="tests.session.cmd.test_schema" file="tests/session/cmd/test_schema.py" line="3" name="test_ok[a/b-&quot;x&#x22;]" time="0.1" />
<testcase classname="tests.session.cmd.test_schema.TestCls" file="tests/session/cmd/test_schema.py" line="9" name="test_m" time="0.1"><failure message="boom">x</failure></testcase>
<testcase classname="tests.test_x" file="tests/test_x.py" name="test_err" time="0"><error message="teardown">x</error></testcase>
<testcase classname="tests.test_x" file="tests/test_x.py" name="test_skip" time="0"><skipped type="pytest.skip" message="s" /></testcase>
<testcase classname="tests.test_x" file="tests/test_x.py" name="test_xf" time="0"><skipped type="pytest.xfail" message="x" /></testcase>
</testsuite></testsuites>`;
	assert.deepEqual(parseJunit(xml), [
		{
			name: 'tests/session/cmd/test_schema.py::test_ok[a/b-"x"]',
			passed: true,
		},
		{
			name: "tests/session/cmd/test_schema.py::TestCls::test_m",
			passed: false,
		},
		{ name: "tests/test_x.py::test_err", passed: false },
		{ name: "tests/test_x.py::test_skip", passed: false },
		{ name: "tests/test_x.py::test_xf", passed: true },
	]);
});

test("a task is resolved only when every fail_to_pass and pass_to_pass test passed", () => {
	const t = { fail_to_pass: ["a::f"], pass_to_pass: ["a::p"] };
	assert.equal(
		resolved(t, [
			{ name: "a::f", passed: true },
			{ name: "a::p", passed: true },
		]),
		true,
	);
	assert.equal(resolved(t, [{ name: "a::f", passed: true }]), false);
	assert.equal(
		resolved(t, [
			{ name: "a::f", passed: true },
			{ name: "a::p", passed: true },
			{ name: "a::p", passed: false },
		]),
		false,
	);
});

test("an inherited test is named by its classname, since xunit1's file is where the test is defined", () => {
	const xml = `<testcase classname="tests.test_b.TestB" file="tests/base.py" line="4" name="test_m[x.y]" time="0" />`;
	assert.deepEqual(parseJunit(xml), [
		{ name: "tests/test_b.py::TestB::test_m[x.y]", passed: true },
	]);
});

test("a junit node id is cut at its first space, as the -rA summary names in SWE-rebench manifests are", () => {
	const xml = `<testcase classname="test.test_mssql_server" file="test/test_mssql_server.py" name="test_tables[Default schema]" />`;
	assert.deepEqual(parseJunit(xml), [
		{ name: "test/test_mssql_server.py::test_tables[Default", passed: true },
	]);
});

test("only a skipped element typed pytest.xfail passes, not a skip whose text mentions it", () => {
	const xml = `<testcase classname="t" file="t.py" name="test_s"><skipped type="pytest.skip" message="s">type="pytest.xfail"</skipped></testcase>`;
	assert.deepEqual(parseJunit(xml), [{ name: "t.py::test_s", passed: false }]);
});
