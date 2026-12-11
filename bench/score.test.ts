import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectCells, goldOnly, scoreCell, scoreTable } from "./score";
import type { Task } from "./task";

const wagtail = {
	id: "wagtail-1",
	source: "wagtail",
	repo: "wagtail/wagtail",
	base_commit: "abc",
	problem_statement: "Add `APIToken` and `BearerTokenAuth`.",
	gold_patch: "",
	test_patch:
		"diff --git a/app/tests/base.py b/app/tests/base.py\n" +
		"diff --git a/app/tests/test_utils.py b/app/tests/test_utils.py\n",
	fail_to_pass: ["app.tests.test_auth.T.test_token"],
	pass_to_pass: [
		"app.tests.test_utils.T.test_old",
		"app.tests.test_utils2.T.test_other",
		"app.tests.test_auth.T.test_old",
	],
	test_cmd: "python runtests.py",
	image: "img",
	scored: true,
} as Task;

const cell = (task: Task, files: Record<string, string>) => {
	const run = mkdtempSync(join(tmpdir(), "equip-score-"));
	const dir = join(run, task.id, "H", "1");
	mkdirSync(dir, { recursive: true });
	for (const [f, text] of Object.entries(files))
		writeFileSync(join(dir, f), text);
	return { run, task, arm: "H", rep: 1, dir };
};

test("cells are the numbered rep dirs with a model.patch, of known tasks only", () => {
	const run = mkdtempSync(join(tmpdir(), "equip-score-"));
	for (const d of [
		"wagtail-1/P/2",
		"wagtail-1/P/10",
		"wagtail-1/P/.claude",
		"wagtail-1/E/1",
		"other/P/1",
	]) {
		mkdirSync(join(run, d), { recursive: true });
		writeFileSync(join(run, d, "model.patch"), "");
	}
	mkdirSync(join(run, "wagtail-1/P/3"));
	assert.deepEqual(
		collectCells([run], [wagtail]).map((c) => `${c.arm}/${c.rep}`),
		["E/1", "P/2", "P/10"],
	);
});

test("gold-only: names missing at base, not from the test patch and not in the ticket, cover their scope's tests", () => {
	const imp = (
		scope: string,
		module: string,
		name: string,
		in_base = false,
	) => ({
		scope,
		module,
		name,
		in_base,
	});
	const g = goldOnly(wagtail, [
		imp("app.tests.test_utils", "app.users.utils", "user_can_manage_token"),
		imp("app.tests.test_utils", "app.users.utils", "get_gravatar_url", true),
		imp("app.tests.test_auth", "app.tests.base", "TestBase"),
		imp("app.tests.test_auth", "app.models", "APIToken"),
		imp("app.tests.test_auth.T.test_token", "app.auth", "BearerTokenAuthX"),
	]);
	assert.deepEqual(
		g.imports.map((i) => i.name),
		["user_can_manage_token", "BearerTokenAuthX"],
	);
	assert.deepEqual(g.tests, [
		"app.tests.test_auth.T.test_token",
		"app.tests.test_utils.T.test_old",
	]);
});

test("a wagtail run scores from bench-django.log; share counts F2P only, P2P gates resolved", () => {
	const log = [
		"test_token (app.tests.test_auth.T.test_token) ... ok",
		"test_new (app.tests.test_auth.T.test_new) ... FAIL",
		"test_old (app.tests.test_auth.T.test_old) ... ok",
		"test_other (app.tests.test_utils2.T.test_other) ... FAIL",
		"test_utils (unittest.loader._FailedTest.app.tests.test_utils) ... ERROR",
		"Ran 5 tests in 0.1s",
		"",
	].join("\n");
	const t = {
		...wagtail,
		fail_to_pass: [...wagtail.fail_to_pass, "app.tests.test_auth.T.test_new"],
	};
	const s = scoreCell(
		cell(t, { "model.patch": "", "bench-django.log": log }),
		new Set(["app.tests.test_utils.T.test_old"]),
	);
	assert.ok(!("error" in s));
	assert.equal(s.resolved, false);
	assert.equal(s.share, 1 / 2);
	assert.deepEqual(s.f2p, { passed: 1, total: 2 });
	assert.deepEqual(s.p2p, { passed: 1, total: 3 });
	assert.deepEqual(s.p2pSecondary, { passed: 1, total: 2 });
});

test("an actual run scores from vitest.json", () => {
	const t = {
		...wagtail,
		id: "actual-1",
		source: "actual",
		fail_to_pass: ["a.test.ts::adds"],
		pass_to_pass: ["a.test.ts::keeps"],
	} as Task;
	const report = {
		numTotalTests: 2,
		testResults: [
			{
				name: "/repo/a.test.ts",
				status: "passed",
				assertionResults: [
					{ ancestorTitles: [], title: "adds", status: "passed" },
					{ ancestorTitles: [], title: "keeps", status: "passed" },
				],
			},
		],
	};
	const s = scoreCell(
		cell(t, { "model.patch": "", "vitest.json": JSON.stringify(report) }),
	);
	assert.ok(!("error" in s));
	assert.equal(s.resolved, true);
	assert.equal(s.share, 1);
});

test("a run whose grading or patch failed, timed out or was killed, or with a missing or cut-short report, is a grade error", () => {
	const log =
		"test_token (app.tests.test_auth.T.test_token) ... ok\nRan 1 test in 0.1s\n";
	const record = (r: object) => JSON.stringify(r);
	for (const files of <Record<string, string>[]>[
		{
			"record.json": record({ grading: { error: "docker died" } }),
			"bench-django.log": log,
		},
		{
			"record.json": record({ patch_error: "git timed out" }),
			"bench-django.log": log,
		},
		{ "record.json": record({ grading: { resolved: false } }) },
		{
			"record.json": record({ grading: { exit_code: 124 } }),
			"bench-django.log": log,
		},
		{
			"record.json": record({ grading: { exit_code: 137 } }),
			"bench-django.log": log,
		},
		{
			"record.json": record({ grading: { exit_code: 1 } }),
			// Cut off before Django's summary.
			"bench-django.log":
				"test_token (app.tests.test_auth.T.test_token) ... ok\n",
		},
	]) {
		const s = scoreCell(cell(wagtail, { "model.patch": "", ...files }));
		assert.ok("error" in s, JSON.stringify(files));
	}
	assert.ok(
		!(
			"error" in
			scoreCell(
				cell(wagtail, {
					"model.patch": "",
					"record.json": record({ grading: { exit_code: 1 } }),
					"bench-django.log": log,
				}),
			)
		),
	);
	const table = scoreTable(
		[cell(wagtail, { "model.patch": "" })],
		new Map([[wagtail.id, undefined]]),
	);
	assert.match(table, /wagtail-1 +H +1 +grade error: no bench-django\.log$/m);
	assert.match(
		table,
		/^run +task +arm +rep +resolved +share +F2P +P2P_secondary /m,
	);
	assert.match(
		table,
		/^P2P = existing tests still passing; secondary view, not the score\.$/m,
	);
});
