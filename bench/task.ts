import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const TaskSchema = z
	.object({
		id: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
		source: z.enum(["actual", "swe-rebench", "wagtail"]),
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
		// Flagged in the results as easier than the rest; still run and scored.
		known_easy: z.boolean().optional(),
	})
	.refine((t) => t.source !== "actual" || /^actual-[1-9]\d*$/.test(t.id), {
		path: ["id"],
		message: "an Actual task id is actual-<PR number>",
	});
export type Task = z.infer<typeof TaskSchema>;

export const TASKS_DIR = fileURLToPath(new URL("tasks/", import.meta.url));
// Epic tasks run only when named, never in a run over the whole bench.
export const EPICS_DIR = fileURLToPath(new URL("epics/", import.meta.url));
// Where an Actual test_cmd has vitest write its JSON report.
export const VITEST_REPORT = "/tmp/vitest.json";
/** A source whose image is built here; SWE-rebench images are pulled instead. */
type Built = Exclude<Task["source"], "swe-rebench">;

/** The Dockerfile that builds a task image. */
export const dockerfileOf = (source: Built) =>
	fileURLToPath(new URL(`images/${source}/Dockerfile`, import.meta.url));

/** A built task image's tag: base commit plus Dockerfile hash, so a Dockerfile edit can't reuse a stale image. */
export const taskImage = (source: Built, baseCommit: string) =>
	`orca-bench/${source}:${baseCommit.slice(0, 12)}-${createHash("sha256")
		.update(readFileSync(dockerfileOf(source)))
		.digest("hex")
		.slice(0, 12)}`;
const EXCLUDED = "excluded.json";

/** Every manifest in a tasks folder (bench/tasks by default), by file name order. */
export const loadTasks = (dir = TASKS_DIR) =>
	readdirSync(dir)
		.filter((f) => f.endsWith(".json") && f !== EXCLUDED)
		.sort()
		.map((f) => {
			try {
				const t = TaskSchema.parse(
					JSON.parse(readFileSync(join(dir, f), "utf8")),
				);
				if (isExcluded(t.id))
					throw new Error(`${t.id} is a ticket-ladder PR (${EXCLUDED})`);
				if (t.repo === ACTUAL_REPO && t.source !== "actual")
					throw new Error(
						`${t.id}: an ${ACTUAL_REPO} task must have source "actual"`,
					);
				return t;
			} catch (e) {
				throw new Error(`${f}: ${e instanceof Error ? e.message : e}`);
			}
		});

const ACTUAL_REPO = "actualbudget/actual";

const excludedPrs: number[] = JSON.parse(
	readFileSync(join(TASKS_DIR, EXCLUDED), "utf8"),
).actual_prs;

/** True for an Actual task built from a PR reserved for the ticket ladder. */
export const isExcluded = (id: string) =>
	excludedPrs.includes(Number(id.match(/^actual-(\d+)$/)?.[1]));

const isTestPath = (path: string) =>
	/\.(test|spec)\.[cm]?[jt]sx?$|\.snap$/.test(path) ||
	/(^|\/)(__tests__|__snapshots__|__mocks__)\//.test(path);

const isBinary = (text: string) =>
	/^(GIT binary patch|Binary files .* differ)$/m.test(text);
const isUnusedBinary = (path: string) =>
	(path.includes("/e2e/") && path.includes("-snapshots/")) ||
	path.startsWith("packages/docs/");

export const filesOf = (diff: string) =>
	diff
		.split(/^(?=diff --git )/m)
		.filter(Boolean)
		.map((text) => ({
			path: text.match(/^diff --git a\/\S+ b\/(\S+)/)?.[1] ?? "",
			text,
		}))
		// gh's PR diff has no full binary index, so a binary section can't apply; e2e snapshots and docs images are never read by unit tests.
		.filter((f) => !(isBinary(f.text) && isUnusedBinary(f.path)));

/** Splits a unified git diff into the source part (gold patch) and the test part. */
export const splitPatch = (diff: string, pr?: string) => {
	const files = filesOf(diff);
	const binary = files.find((f) => isBinary(f.text));
	if (binary)
		throw new Error(
			`#${pr}: binary file ${binary.path} can't be imported from the PR diff`,
		);
	const pick = (wantTest: boolean) =>
		files
			.filter((f) => isTestPath(f.path) === wantTest)
			.map((f) => f.text)
			.join("");
	return { source: pick(false), test: pick(true) };
};

/** Names whose every result passed: a teardown ERROR or a failing duplicate name counts against it. */
export const passedNames = (results: TestResult[]) => {
	const failed = new Set(results.filter((t) => !t.passed).map((t) => t.name));
	return new Set(
		results.filter((t) => t.passed && !failed.has(t.name)).map((t) => t.name),
	);
};

/**
 * SWE-bench's rule over the runs of the PR's own test files: fail_to_pass passes after
 * the gold patch but not before it; pass_to_pass passes both times.
 */
export const selectTests = (before: TestResult[], after: TestResult[]) => {
	if (!before.length)
		throw new Error("the before run has no results: it crashed or was cut off");
	const passedBefore = passedNames(before);
	const passedAfter = [...passedNames(after)];
	return {
		fail_to_pass: passedAfter.filter((n) => !passedBefore.has(n)),
		pass_to_pass: passedAfter.filter((n) => passedBefore.has(n)),
	};
};

/**
 * Before (test patch only): every fail_to_pass test failed, or its file failed to collect
 * or import; a run with no results is no "fail". pass_to_pass passes. After (gold too): all pass.
 */
export const goldCheck = (
	task: Pick<Task, "fail_to_pass" | "pass_to_pass">,
	before: TestResult[],
	after: TestResult[],
) => {
	const b = passedNames(before);
	const failedBefore = new Set(
		before.filter((t) => !t.passed).map((t) => t.name),
	);
	return {
		before:
			task.fail_to_pass.every(
				(n) => failedBefore.has(n) || failedBefore.has(n.split("::")[0]),
			) && task.pass_to_pass.every((n) => b.has(n)),
		after: resolved(task, after),
	};
};

/** Resolved: every fail_to_pass and pass_to_pass test passed. */
export const resolved = (
	task: Pick<Task, "fail_to_pass" | "pass_to_pass">,
	results: TestResult[],
) => {
	const passed = passedNames(results);
	return [...task.fail_to_pass, ...task.pass_to_pass].every((n) =>
		passed.has(n),
	);
};

export type GoldRow = {
	id: string;
	source: Task["source"];
	before: boolean;
	after: boolean;
	seconds: number;
};

/** Rows as aligned columns, two spaces apart; the last column is not padded. */
export const padTable = (rows: string[][]) => {
	const widths = rows[0].map((_, i) =>
		Math.max(...rows.map((r) => r[i]?.length ?? 0)),
	);
	return rows
		.map((r) =>
			r.map((v, i) => (i < r.length - 1 ? v.padEnd(widths[i]) : v)).join("  "),
		)
		.join("\n");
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
	return {
		text: padTable(cells),
		ok: rows.every((r) => r.before && r.after),
	};
};

export type TestResult = { name: string; passed: boolean };

/** Reads per-test outcomes from a test_cmd log: pytest -rA summary lines, Django's verbose runner, or Actual's vitest JSON report. */
export const parseResults = (
	source: Task["source"],
	log: string,
): TestResult[] => {
	if (source === "wagtail")
		// Django's runner at verbosity 2: "name (module.Class.name)", an optional docstring line, " ... status".
		// A module that fails to import reports as unittest.loader._FailedTest.<module>.
		return [
			...log.matchAll(
				/^[\w.]+ \(([\w.]+)\)\n?(?:.*?) \.\.\. (ok|FAIL|ERROR|skipped|expected failure|unexpected success)/gm,
			),
		].map(([, id, status]) => ({
			name: (id as string).replace(/^unittest\.loader\._FailedTest\./, ""),
			passed: status === "ok" || status === "expected failure",
		}));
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
			status: string;
			assertionResults: {
				ancestorTitles: string[];
				title: string;
				status: string;
			}[];
		}[];
	};
	return report.testResults.flatMap((f) => {
		const file = f.name.replace(/^\/repo\//, "");
		// A file that failed with no tests is a collection or import error: report it as the file.
		if (f.status === "failed" && !f.assertionResults.length)
			return [{ name: file, passed: false }];
		return f.assertionResults.map((t) => ({
			name: `${file}::${[...t.ancestorTitles, t.title].join(" > ")}`,
			passed: t.status === "passed",
		}));
	});
};

const ENTITIES: Record<string, string> = {
	quot: '"',
	apos: "'",
	lt: "<",
	gt: ">",
	amp: "&",
};
const unescapeXml = (v: string) =>
	v.replace(/&(?:#(x?)([0-9a-f]+)|(\w+));/gi, (all, hex, code, name) =>
		code
			? String.fromCodePoint(Number.parseInt(code, hex ? 16 : 10))
			: (ENTITIES[name] ?? all),
	);

/**
 * Reads a pytest --junitxml report written with junit_family=xunit1, whose `file` attribute
 * rebuilds the node id (path::Class::name). xfail counts as a pass, as in parseResults.
 * For a test inherited from another file, `file` is where it is defined, so the path comes
 * from the classname, taking its trailing capitalised parts as classes.
 */
export const parseJunit = (xml: string): TestResult[] =>
	[...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(
		([, attrs, body = ""]) => {
			const attr = (k: string) =>
				unescapeXml(attrs.match(new RegExp(`\\b${k}="([^"]*)"`))?.[1] ?? "");
			let file = attr("file");
			const classname = attr("classname");
			const module = file.replace(/\.py$/, "").replaceAll("/", ".");
			let classes = classname.startsWith(`${module}.`)
				? classname.slice(module.length + 1).split(".")
				: [];
			if (classname !== module && !classes.length) {
				const parts = classname.split(".");
				let first = parts.length;
				while (first && /^[A-Z]/.test(parts[first - 1])) first--;
				file = `${parts.slice(0, first).join("/")}.py`;
				classes = parts.slice(first);
			}
			return {
				// SWE-bench's log parser takes the name up to the first space, and the manifests keep that.
				name: [file, ...classes, attr("name")].join("::").split(/\s/)[0],
				passed:
					!/<(failure|error)\b/.test(body) &&
					(!/<skipped\b/.test(body) ||
						/<skipped\b[^>]*\btype="pytest\.xfail"/.test(body)),
			};
		},
	);
