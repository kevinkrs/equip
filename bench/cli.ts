import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ensureImage, LIMITS, platform } from "./image";
import { benchJudge } from "./judge";
import {
	benchMarker,
	checkUsage,
	MARKER_TASK,
	PILOT,
	pilotGates,
	pilotPlan,
} from "./pilot";
import { benchRun, prepare, RUN_TIMEOUT, RUNS_DIR } from "./run";
import { collectCells, goldOnly, scoreTable, testImports } from "./score";
import { must, sh, yieldToSignals } from "./sh";
import {
	EPICS_DIR,
	filesOf,
	type GoldRow,
	goldCheck,
	goldTable,
	isExcluded,
	loadTasks,
	parseResults,
	selectTests,
	splitPatch,
	TASKS_DIR,
	type Task,
	TaskSchema,
	taskImage,
	VITEST_REPORT,
} from "./task";
import { benchTokens } from "./tokens";

// bun bench gold [--tasks a,b] [--timeout s]        gold check: test patch fails before, gold + test patch passes after
// bun bench import actual <pr>           write bench/tasks/actual-<pr>.json from a merged actualbudget/actual PR
// bun bench sandbox-check                runs bench/sandbox-check.ts (egress and collector check)
// bun bench run --arms A,B --tasks a,b [--reps n] [--timeout s] [--arm-b-file f] [--claude-bin f] [--setup f]
//                                        claude -p per task × arm × rep in the sandbox, graded offline; needs BENCH_CREDENTIAL.
//                                        --claude-bin swaps in a fake claude (tests only).
//                                        --setup gives arms D this setup instead of a paid triage (tests only).
// bun bench tokens <run-id>              telemetry tokens against modelUsage, 2% per run and token type
// bun bench pilot [--tasks a,b] [--usage-file f] [--force] [--arm-b-file f] [--claude-bin f]
//                                        gold, then the pilot plan in one run, then tokens; prints the four gates.
//                                        Refuses unless the usage file (or BENCH_USAGE_FILE) reads seven_day_pct under 30.
// bun bench marker --arm-b-file f [--usage-file f] [--force] [--claude-bin f]
//                                        one Haiku run that must answer with a nonce appended to arm B's prompt
// bun bench judge <run-dir>... [--claude-bin f]
//                                        blind diff judge on the epics' runs: random labels, a sealed mapping, one
//                                        claude -p per diff; needs BENCH_CREDENTIAL. --claude-bin swaps in a fake claude.
// bun bench score <run-dir>...           per run: resolved, hidden-test share, F2P/P2P, and the same without gold-only tests
// The 3 SWE-rebench manifests are rows of nebius/SWE-rebench-leaderboard, committed as-is.
const usage =
	"Usage: bench gold [--tasks a,b] [--timeout seconds] | bench import actual <pr> | bench sandbox-check\n" +
	"  | bench run --arms A,B --tasks a,b [--reps n] [--timeout seconds] [--arm-b-file path] [--claude-bin path] [--setup path] | bench tokens <run-id>\n" +
	"  | bench pilot [--tasks a,b] [--usage-file path] [--force] [--timeout seconds] [--arm-b-file path] [--claude-bin path]\n" +
	"  | bench marker --arm-b-file path [--usage-file path] [--force] [--claude-bin path]\n" +
	"  | bench judge <run-dir>... [--claude-bin path] | bench score <run-dir>...";

// Test env per Actual package, from each package's own "test" script.
const ACTUAL_TEST_ENV: Record<string, string> = {
	"loot-core": "ENV=node ",
	"desktop-client": "",
	"sync-server":
		"NODE_ENV=test NODE_OPTIONS='--experimental-vm-modules --trace-warnings' ",
};

const DEFAULT_TIMEOUT = 600;
// spawnSync blocks the event loop, so a SIGINT is handled at the next yield, after the
// running container has finished and its finally has removed it. Only gold and import
// register this: sandbox-check has its own handler that tears the sandbox down, and pilot
// removes it before its sandbox starts.
const exitOnSigint = () => {
	const exit = () => process.exit(130);
	process.on("SIGINT", exit);
	return () => process.off("SIGINT", exit);
};

/**
 * Applies a patch in a fresh offline container, then runs the task's test_cmd, both under
 * `timeout` inside the container. The container is removed even when this throws.
 */
const runTests = (t: Task, patch: string, seconds = DEFAULT_TIMEOUT) => {
	const name = `equip-bench-${t.id}-${randomBytes(4).toString("hex")}`;
	try {
		const { out, err, code } = sh(
			[
				"docker",
				"run",
				"--rm",
				"-i",
				"--name",
				name,
				"--network",
				"none",
				...LIMITS,
				...platform(t),
				t.image,
				"timeout",
				"-k",
				"10",
				String(seconds),
				"bash",
				"-c",
				`git apply - || { echo "patch did not apply" >&2; exit 97; }\n${t.test_cmd}`,
			],
			patch,
		);
		if (code === 124) throw new Error(`${t.id}: timed out after ${seconds} s`);
		if (code === 137)
			throw new Error(`${t.id}: killed (timeout -k or out of memory)`);
		// A patch that does not apply is a broken task, never a "fails before".
		if (code === 97) throw new Error(`${t.id}: ${err.trim().slice(-1000)}`);
		return parseResults(t.source, `${out}\n${err}`);
	} finally {
		sh(["docker", "rm", "-f", name]);
	}
};

/** Seconds cover the two test containers only, not an image build or pull. */
const gold = async (t: Task, seconds?: number): Promise<GoldRow> => {
	let start = performance.now();
	let check = { before: false, after: false };
	try {
		ensureImage(t);
		start = performance.now();
		const before = runTests(t, t.test_patch, seconds);
		await yieldToSignals();
		const after = runTests(t, t.gold_patch + t.test_patch, seconds);
		check = goldCheck(t, before, after);
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
	}
	const row = {
		id: t.id,
		source: t.source,
		...check,
		seconds: (performance.now() - start) / 1000,
	};
	console.error(
		`${t.id}: before ${row.before ? "ok" : "WRONG"}, after ${row.after ? "ok" : "WRONG"}, ${row.seconds.toFixed(1)} s`,
	);
	return row;
};

const goldRows = async (tasks: Task[], seconds?: number) => {
	const rows: GoldRow[] = [];
	for (const t of tasks) {
		await yieldToSignals();
		rows.push(await gold(t, seconds));
	}
	return rows;
};

const write = (t: Task) => {
	const file = `${TASKS_DIR}${t.id}.json`;
	writeFileSync(file, `${JSON.stringify(TaskSchema.parse(t), null, "\t")}\n`);
	console.log(
		`Wrote ${file}: ${t.fail_to_pass.length} fail_to_pass, ${t.pass_to_pass.length} pass_to_pass`,
	);
};

const gh = (path: string, accept = "application/vnd.github+json") =>
	must(["gh", "api", "-H", `Accept: ${accept}`, path]);

const importActual = async (pr: string) => {
	const id = `actual-${pr}`;
	if (isExcluded(id))
		throw new Error(`#${pr} is a ticket-ladder PR (bench/tasks/excluded.json)`);
	const repo = "actualbudget/actual";
	const meta = JSON.parse(gh(`repos/${repo}/pulls/${pr}`));
	if (!meta.merged_at) throw new Error(`#${pr} is not merged`);
	const { source, test } = splitPatch(
		gh(`repos/${repo}/pulls/${pr}`, "application/vnd.github.diff"),
		pr,
	);
	const testFiles = filesOf(test).map((f) => f.path);
	const pkgs = new Set(testFiles.map((f) => f.split("/")[1]));
	const [pkg] = pkgs;
	if (pkgs.size !== 1 || !(pkg in ACTUAL_TEST_ENV))
		throw new Error(
			`#${pr}: tests must sit in one known package, got ${[...pkgs]}`,
		);
	const files = testFiles.map((f) => f.slice(`packages/${pkg}/`.length));
	// A PR body describes the fix, so only a linked issue may seed the statement, and a
	// statement already in the manifest (written by hand) is kept on re-import.
	const file = `${TASKS_DIR}${id}.json`;
	const kept = existsSync(file)
		? TaskSchema.parse(JSON.parse(readFileSync(file, "utf8"))).problem_statement
		: "";
	const issues = JSON.parse(
		must([
			"gh",
			"api",
			"graphql",
			"-f",
			`query={repository(owner:"actualbudget",name:"actual"){pullRequest(number:${Number(pr)}){closingIssuesReferences(first:5){nodes{title body}}}}}`,
		]),
	).data.repository.pullRequest.closingIssuesReferences.nodes as {
		title: string;
		body: string;
	}[];
	const statement =
		kept ||
		issues
			.map((i) => `${i.title}\n\n${i.body}`)
			.join("\n\n")
			.replace(/<!--[\s\S]*?-->/g, "")
			.trim();
	if (!statement)
		console.error(`${id}: no linked issue; write problem_statement by hand`);
	const draft: Task = {
		id,
		source: "actual",
		repo,
		base_commit: meta.base.sha,
		problem_statement: statement,
		gold_patch: source,
		test_patch: test,
		fail_to_pass: ["pending"],
		pass_to_pass: [],
		test_cmd: `cd packages/${pkg} && ${ACTUAL_TEST_ENV[pkg]}yarn vitest run --reporter=json --outputFile=${VITEST_REPORT} ${files.join(" ")}; cat ${VITEST_REPORT}`,
		image: taskImage("actual", meta.base.sha),
		scored: true,
	};
	ensureImage(draft);
	const before = runTests(draft, test);
	await yieldToSignals();
	const after = runTests(draft, source + test);
	const picked = selectTests(before, after);
	if (!picked.fail_to_pass.length)
		throw new Error(`#${pr}: no test fails before and passes after`);
	write({ ...draft, ...picked });
};

const args = (() => {
	try {
		return parseArgs({
			options: {
				tasks: { type: "string" },
				timeout: { type: "string" },
				arms: { type: "string" },
				reps: { type: "string" },
				"arm-b-file": { type: "string" },
				"claude-bin": { type: "string" },
				setup: { type: "string" },
				"usage-file": { type: "string" },
				force: { type: "boolean" },
			},
			allowPositionals: true,
			strict: true,
		});
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
		return undefined;
	}
})();
const [command, ...rest] = args?.positionals ?? [];
const list = (v?: string) => v?.split(",").filter(Boolean);
const pickTasks = (want?: string[]) => {
	const all = want ? [...loadTasks(), ...loadTasks(EPICS_DIR)] : loadTasks();
	const unknown = want?.filter((id) => !all.some((t) => t.id === id)) ?? [];
	if (unknown.length) throw new Error(`Unknown tasks: ${unknown.join(", ")}`);
	return all.filter((t) => !want || want.includes(t.id));
};
/** Before any paid call: the usage file must show the plan under its limit, unless --force. */
const guardUsage = () => {
	const g = checkUsage(
		args?.values["usage-file"] ?? process.env.BENCH_USAGE_FILE,
		args?.values.force ?? false,
	);
	if (!g.ok) throw new Error(g.text);
	console.error(g.text);
};
const positive = (v: string | undefined, fallback: number, flag: string) => {
	const n = Number(v ?? fallback);
	if (!(n > 0)) throw new Error(`${flag} takes a positive number`);
	return n;
};

try {
	if (command === "gold" && !rest.length) {
		exitOnSigint();
		const tasks = pickTasks(list(args?.values.tasks));
		const seconds = positive(
			args?.values.timeout,
			DEFAULT_TIMEOUT,
			"--timeout",
		);
		const { text, ok } = goldTable(await goldRows(tasks, seconds));
		console.log(text);
		if (!ok) process.exitCode = 1;
	} else if (command === "pilot" && !rest.length) {
		const v = args?.values ?? {};
		guardUsage();
		const tasks = pickTasks(list(v.tasks));
		const request = {
			...PILOT,
			tasks,
			timeout: positive(v.timeout, RUN_TIMEOUT, "--timeout"),
			armBFile: v["arm-b-file"],
			claudeBin: v["claude-bin"],
		};
		// Arm B's file and the credential are checked before gold, which takes minutes.
		prepare(request);
		console.error(pilotPlan(tasks));
		const stop = exitOnSigint();
		const rows = await goldRows(tasks);
		// A Ctrl-C during the last gold task is still pending: let it exit before its handler goes.
		await yieldToSignals();
		stop();
		const g = goldTable(rows);
		console.error(g.text);
		if (!g.ok) throw new Error("gold failed: the pilot stops before any run");
		const runDir = await benchRun(request);
		const gates = pilotGates({
			tasks: tasks.length,
			tokens: benchTokens(runDir),
			csv: readFileSync(join(runDir, "results.csv"), "utf8"),
		});
		console.log(`${runDir}\n${gates.text}`);
		if (!gates.ok) process.exitCode = 1;
	} else if (command === "marker" && !rest.length) {
		const v = args?.values ?? {};
		if (!v["arm-b-file"])
			throw new Error(
				"bench marker needs --arm-b-file <path to arm-b/AGENTS.md>",
			);
		guardUsage();
		const m = await benchMarker({
			task: pickTasks([MARKER_TASK])[0],
			armBFile: v["arm-b-file"],
			claudeBin: v["claude-bin"],
		});
		console.log(
			`marker: ${m.pass ? "pass" : "FAIL"}, nonce ${m.nonce}, num_turns ${m.num_turns}, result ${JSON.stringify(m.result)}, ${join(m.runDir, "marker", "marker.json")}`,
		);
		if (!m.pass) process.exitCode = 1;
	} else if (
		command === "import" &&
		rest[0] === "actual" &&
		/^\d+$/.test(rest[1] ?? "") &&
		rest.length === 2
	) {
		exitOnSigint();
		await importActual(rest[1]);
	} else if (command === "run" && !rest.length) {
		const v = args?.values ?? {};
		const want = list(v.tasks);
		const arms = list(v.arms);
		if (!want?.length || !arms?.length)
			throw new Error("bench run needs --arms and --tasks");
		const reps = positive(v.reps, 1, "--reps");
		if (!Number.isInteger(reps)) throw new Error("--reps takes a whole number");
		console.log(
			await benchRun({
				arms,
				tasks: pickTasks(want),
				reps,
				timeout: positive(v.timeout, RUN_TIMEOUT, "--timeout"),
				armBFile: v["arm-b-file"],
				claudeBin: v["claude-bin"],
				setup: v.setup,
			}),
		);
	} else if (command === "tokens" && rest.length === 1) {
		const { text, ok } = benchTokens(join(RUNS_DIR, rest[0]));
		console.log(text);
		if (!ok) process.exitCode = 1;
	} else if (command === "judge" && rest.length) {
		console.log(
			await benchJudge({
				runDirs: rest,
				tasks: loadTasks(EPICS_DIR),
				claudeBin: args?.values["claude-bin"],
			}),
		);
	} else if (command === "score" && rest.length) {
		const cells = collectCells(rest, [...loadTasks(), ...loadTasks(EPICS_DIR)]);
		if (!cells.length) throw new Error("no runs with a model.patch found");
		const tasks = new Map(cells.map((c) => [c.task.id, c.task]));
		const gold = new Map(
			[...tasks.values()].map((t) => [
				t.id,
				t.source === "wagtail" ? goldOnly(t, testImports(t)) : undefined,
			]),
		);
		console.log(scoreTable(cells, gold));
	} else if (command === "sandbox-check" && !rest.length) {
		await import("./sandbox-check");
	} else {
		console.error(usage);
		process.exitCode = 2;
	}
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
}
