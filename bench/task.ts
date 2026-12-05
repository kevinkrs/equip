import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";

export const TaskSchema = z.object({
	id: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
	source: z.enum(["actual", "swe-rebench"]),
	repo: z.string(),
	base_commit: z.string(),
	problem_statement: z.string(),
	gold_patch: z.string(),
	test_patch: z.string(),
	fail_to_pass: z.array(z.string()).min(1),
	pass_to_pass: z.array(z.string()),
	test_cmd: z.string(),
	image: z.string(),
	scored: z.boolean(),
});
export type Task = z.infer<typeof TaskSchema>;

export const parseTask = (data: unknown): Task => TaskSchema.parse(data);

export const TASKS_DIR = new URL("tasks/", import.meta.url).pathname;
const EXCLUDED = "excluded.json";

/** Every manifest in bench/tasks, by file name order. */
export const loadTasks = () =>
	readdirSync(TASKS_DIR)
		.filter((f) => f.endsWith(".json") && f !== EXCLUDED)
		.sort()
		.map((f) => {
			try {
				return parseTask(JSON.parse(readFileSync(TASKS_DIR + f, "utf8")));
			} catch (e) {
				throw new Error(`${f}: ${e instanceof Error ? e.message : e}`);
			}
		});

const excludedPrs: number[] = JSON.parse(
	readFileSync(TASKS_DIR + EXCLUDED, "utf8"),
).actual_prs;

/** True for an Actual task built from a PR reserved for the ticket ladder. */
export const isExcluded = (id: string) =>
	excludedPrs.includes(Number(id.match(/^actual-(\d+)$/)?.[1]));

const isTestPath = (path: string) =>
	/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)__tests__\//.test(path);

const filesOf = (diff: string) =>
	diff
		.split(/^(?=diff --git )/m)
		.filter(Boolean)
		.map((text) => ({
			path: text.match(/^diff --git a\/\S+ b\/(\S+)/)?.[1] ?? "",
			text,
		}));

/** Splits a unified git diff into the source part (gold patch) and the test part. */
export const splitPatch = (diff: string) => {
	const files = filesOf(diff);
	const pick = (wantTest: boolean) =>
		files
			.filter((f) => isTestPath(f.path) === wantTest)
			.map((f) => f.text)
			.join("");
	return { source: pick(false), test: pick(true) };
};

/** Line numbers, in the new file, of every line a diff adds, per file path. */
export const addedLines = (diff: string) => {
	const out = new Map<string, Set<number>>();
	for (const { path, text } of filesOf(diff)) {
		const lines = new Set<number>();
		let n = 0;
		for (const line of text.split("\n")) {
			const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
			if (hunk) n = Number(hunk[1]);
			else if (!n || line.startsWith("\\")) continue;
			else if (line.startsWith("+")) lines.add(n++);
			else if (line.startsWith(" ")) n++;
		}
		out.set(path, lines);
	}
	return out;
};

const passedNames = (results: TestResult[]) =>
	new Set(results.filter((t) => t.passed).map((t) => t.name));

/**
 * SWE-bench's rule, narrowed to the PR's own tests: fail_to_pass is every test whose
 * declaration line the PR adds and that fails before but passes after the gold patch.
 * pass_to_pass is every test that passes both times.
 */
export const selectTests = (
	added: Map<string, Set<number>>,
	before: TestResult[],
	after: TestResult[],
) => {
	const passedBefore = passedNames(before);
	const passedAfter = after.filter((t) => t.passed);
	return {
		fail_to_pass: passedAfter
			.filter(
				(t) =>
					!passedBefore.has(t.name) &&
					t.file !== undefined &&
					t.line !== undefined &&
					added.get(t.file)?.has(t.line),
			)
			.map((t) => t.name),
		pass_to_pass: passedAfter
			.filter((t) => passedBefore.has(t.name))
			.map((t) => t.name),
	};
};

/** Before (test patch only): fail_to_pass fails, pass_to_pass passes. After (gold too): all pass. */
export const goldCheck = (
	task: Pick<Task, "fail_to_pass" | "pass_to_pass">,
	before: TestResult[],
	after: TestResult[],
) => {
	const b = passedNames(before);
	const a = passedNames(after);
	return {
		before:
			task.fail_to_pass.every((n) => !b.has(n)) &&
			task.pass_to_pass.every((n) => b.has(n)),
		after: [...task.fail_to_pass, ...task.pass_to_pass].every((n) => a.has(n)),
	};
};

export type GoldRow = {
	id: string;
	source: Task["source"];
	before: boolean;
	after: boolean;
	seconds: number;
};

export const goldTable = (rows: GoldRow[]) => {
	const cells = [
		["task", "source", "before", "after", "seconds", "gold"],
		...rows.map((r) => [
			r.id,
			r.source,
			r.before ? "ok" : "WRONG",
			r.after ? "ok" : "WRONG",
			r.seconds.toFixed(1),
			r.before && r.after ? "pass" : "FAIL",
		]),
	];
	const widths = cells[0].map((_, i) =>
		Math.max(...cells.map((c) => c[i].length)),
	);
	return {
		text: cells
			.map((c) =>
				c
					.map((v, i) => (i < c.length - 1 ? v.padEnd(widths[i]) : v))
					.join("  "),
			)
			.join("\n"),
		ok: rows.every((r) => r.before && r.after),
	};
};

export type TestResult = {
	name: string;
	passed: boolean;
	file?: string;
	line?: number;
};

/** Reads per-test outcomes from a test_cmd log: pytest -rA summary lines, or Actual's vitest JSON report. */
export const parseResults = (
	source: Task["source"],
	log: string,
): TestResult[] => {
	if (source === "swe-rebench")
		// Same rule as SWE-bench's parse_log_pytest: "<STATUS> <name>" lines.
		return [
			...log.matchAll(/^(PASSED|FAILED|XFAIL|ERROR|SKIPPED|XPASS) (\S+)/gm),
		].map(([, status, name]) => ({
			name: name as string,
			passed: status === "PASSED" || status === "XFAIL",
		}));
	const json = log.split("\n").find((l) => l.startsWith('{"numTotalTest'));
	if (!json) return [];
	const report = JSON.parse(json) as {
		testResults: {
			name: string;
			assertionResults: {
				ancestorTitles: string[];
				title: string;
				status: string;
				location?: { line: number };
			}[];
		}[];
	};
	return report.testResults.flatMap((f) => {
		const file = f.name.replace(/^\/repo\//, "");
		return f.assertionResults.map((t) => ({
			name: `${file}::${[...t.ancestorTitles, t.title].join(" > ")}`,
			passed: t.status === "passed",
			file,
			line: t.location?.line,
		}));
	});
};
