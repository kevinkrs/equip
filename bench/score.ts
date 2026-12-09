import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ensureImage, LIMITS, platform } from "./image";
import { REPORTS, readCopied } from "./run";
import { must } from "./sh";
import { filesOf, padTable, passedNames, type Task } from "./task";

/** One graded run: <run dir>/<task>/<arm>/<rep>/ with its model.patch. */
export type Cell = {
	run: string;
	task: Task;
	arm: string;
	rep: number;
	dir: string;
};

/** Every graded run in the given run dirs, for the given tasks, in run dir, task, arm, rep order. */
export const collectCells = (runDirs: string[], tasks: Task[]): Cell[] =>
	runDirs.flatMap((run) =>
		tasks
			.filter((task) => existsSync(join(run, task.id)))
			.flatMap((task) =>
				readdirSync(join(run, task.id))
					.sort()
					.flatMap((arm) =>
						readdirSync(join(run, task.id, arm))
							.filter((rep) => /^\d+$/.test(rep))
							.sort((a, b) => Number(a) - Number(b))
							.map((rep) => ({
								run,
								task,
								arm,
								rep: Number(rep),
								dir: join(run, task.id, arm, rep),
							}))
							.filter((c) => existsSync(join(c.dir, "model.patch"))),
					),
			),
	);

export type Import = {
	scope: string;
	module: string;
	name: string;
	in_base: boolean;
};

const GOLD_ONLY_PY = new URL("gold-only.py", import.meta.url);

/** Every import of the repo's own code in a Python task's test files, from its image at the base commit, offline. */
export const testImports = (t: Task): Import[] => {
	ensureImage(t);
	return JSON.parse(
		must(
			[
				"docker",
				"run",
				"--rm",
				"-i",
				"--network",
				"none",
				...LIMITS,
				...platform(t),
				"--entrypoint",
				"bash",
				t.image,
				"-c",
				`git config --global --add safe.directory '*' && git apply - && python3 -c "$0" "$@"`,
				readFileSync(GOLD_ONLY_PY, "utf8"),
				t.base_commit,
				...filesOf(t.test_patch)
					.map((f) => f.path)
					.filter((p) => p.endsWith(".py")),
			],
			t.test_patch,
		),
	);
};

/**
 * Hidden tests that import a name only the gold patch has: not defined at the base commit, not
 * from a file of the test patch, and not named in the ticket. An import covers the tests in its
 * scope: a module-level one the whole module, since the module then fails to load.
 */
export const goldOnly = (t: Task, imports: Import[]) => {
	const testModules = new Set(
		filesOf(t.test_patch).map((f) =>
			f.path.replace(/\.py$/, "").replaceAll("/", "."),
		),
	);
	const found = imports.filter(
		(i) =>
			!i.in_base &&
			!testModules.has(i.module) &&
			!new RegExp(`\\b${i.name}\\b`).test(t.problem_statement),
	);
	const tests = [...t.fail_to_pass, ...t.pass_to_pass].filter((n) =>
		found.some((i) => n === i.scope || n.startsWith(`${i.scope}.`)),
	);
	return { imports: found, tests };
};

const count = (
	names: string[],
	passed: Set<string>,
	without = new Set<string>(),
) => {
	const kept = names.filter((n) => !without.has(n));
	return {
		passed: kept.filter((n) => passed.has(n)).length,
		total: kept.length,
	};
};

/**
 * A run's score from its own report file: resolved (every F2P and P2P test passes), the share of
 * F2P tests that pass (P2P tests are a gate, counted in resolved), F2P and P2P counts, and the
 * same counts without the gold-only tests. A run whose grading failed, was cut off by its
 * timeout or killed, or whose report is missing or cut short, gets its error instead.
 */
export function scoreCell(c: Cell, goldOnlyTests = new Set<string>()) {
	const t = c.task;
	const record = JSON.parse(readCopied(join(c.dir, "record.json")) ?? "{}");
	const error = record.grading?.error ?? record.patch_error;
	if (error) return { error: String(error) };
	const exit = record.grading?.exit_code;
	if (exit === 124 || exit === 137) return { error: `tests exited ${exit}` };
	const report = REPORTS[t.source];
	const text = readCopied(join(c.dir, basename(report.path)));
	if (text === undefined) return { error: `no ${basename(report.path)}` };
	// Django prints "Ran N tests" only once every test has run.
	if (t.source === "wagtail" && !/^Ran \d+ tests?/m.test(text))
		return { error: `${basename(report.path)} has no "Ran N tests" line` };
	const passed = passedNames(report.parse(text));
	const f2p = count(t.fail_to_pass, passed);
	const p2p = count(t.pass_to_pass, passed);
	return {
		resolved: f2p.passed === f2p.total && p2p.passed === p2p.total,
		share: f2p.passed / f2p.total,
		f2p,
		p2p,
		f2pSecondary: count(t.fail_to_pass, passed, goldOnlyTests),
		p2pSecondary: count(t.pass_to_pass, passed, goldOnlyTests),
	};
}

const frac = (c: { passed: number; total: number }) => `${c.passed}/${c.total}`;

/** The score table, one row per run, plus each task's gold-only tests and the imports behind them. */
export function scoreTable(
	cells: Cell[],
	gold: Map<string, ReturnType<typeof goldOnly> | undefined>,
) {
	const table = padTable([
		[
			"run",
			"task",
			"arm",
			"rep",
			"resolved",
			"share",
			"F2P",
			"P2P_secondary",
			"F2P_no_gold",
			"P2P_secondary_no_gold",
		],
		...cells.map((c) => {
			const s = scoreCell(c, new Set(gold.get(c.task.id)?.tests));
			const id = [basename(c.run), c.task.id, c.arm, String(c.rep)];
			return "error" in s
				? [...id, `grade error: ${s.error}`]
				: [
						...id,
						s.resolved ? "yes" : "no",
						s.share.toFixed(3),
						frac(s.f2p),
						frac(s.p2p),
						frac(s.f2pSecondary),
						frac(s.p2pSecondary),
					];
		}),
	]);
	const lists = [...gold].map(([id, g]) =>
		!g
			? `${id}: gold-only tests not derived (Django tasks only); the secondary view equals the primary`
			: [
					`${id}: ${g.tests.length} gold-only tests, from ${g.imports.map((i) => `${i.scope} imports ${i.module}.${i.name}`).join("; ") || "no import"}`,
					...g.tests.map((n) => `  ${n}`),
				].join("\n"),
	);
	return [
		table,
		"P2P = existing tests still passing; secondary view, not the score.",
		"",
		...lists,
	].join("\n");
}
