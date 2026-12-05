import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { planWorker, WRITE } from "#/executor/claude-code";
import { agentImage, type Image, LIMITS, platform } from "./image";
import { credentialEnv, NETWORK, PROXY, taskEnv, withSandbox } from "./sandbox";
import { docker, must, yieldToSignals } from "./sh";
import {
	filesOf,
	parseJunit,
	parseResults,
	resolved,
	type Task,
	VITEST_REPORT,
} from "./task";

/** An arm is a model plus an optional appended prompt; nothing else differs. C is in the table, not in the pilot set. */
export const ARMS: Record<string, { model: string; appendPrompt: boolean }> = {
	A: { model: "claude-sonnet-5-5", appendPrompt: false },
	"A-light": { model: "claude-haiku-5-5", appendPrompt: false },
	B: { model: "claude-sonnet-5-5", appendPrompt: true },
	C: { model: "claude-fable-5-2", appendPrompt: false },
};
// bench marker's one call: Haiku, cheapest, since it only has to repeat a line of its prompt.
export const MARKER_MODEL = "claude-haiku-5-5";
// The caps, the same for every arm: turns, and wall-clock seconds per claude -p run.
export const MAX_TURNS = 100;
export const RUN_TIMEOUT = 1800;
export const RUNS_DIR = ".bench/runs";
// In the run container: the settings and prompt files, and a fake claude when one is given.
const IN = "/bench";
const GRADE_TIMEOUT = 600;
const sha256 = (data: string | Buffer) =>
	createHash("sha256").update(data).digest("hex");

/**
 * The claude -p process for one task × arm × rep, with the executor's isolation flags. With a
 * marker prompt it is bench marker's process instead: that prompt appended the way arm B's is,
 * on Haiku, with no tools and one turn, so only the system prompt can hold the answer.
 */
export function planArm(o: {
	arm: string;
	armPrompt: string | null;
	task: Task;
	rep: number;
	runId: string;
	cwd: string;
	marker?: string;
}) {
	const arm = ARMS[o.arm];
	const plain = o.marker === undefined;
	return planWorker({
		stage: "bench",
		agent: `arm-${o.arm.toLowerCase()}`,
		model: plain ? arm.model : MARKER_MODEL,
		tools: plain ? WRITE : [],
		maxTurns: plain ? MAX_TURNS : 1,
		prompt: o.marker ?? (arm.appendPrompt ? o.armPrompt : null),
		task: o.task.problem_statement,
		cwd: o.cwd,
		runDir: IN,
		// A fresh container per run, so this config dir is fresh too.
		configDir: "/home/agent/claude-config",
		attributes: {
			"bench.run_id": o.runId,
			"bench.arm": o.arm,
			"bench.task": o.task.id,
			"bench.rep": String(o.rep),
		},
	});
}

type ModelUsage = Record<
	string,
	{
		inputTokens?: number;
		outputTokens?: number;
		cacheReadInputTokens?: number;
		cacheCreationInputTokens?: number;
	}
>;
export type Result = {
	result?: string;
	session_id?: string;
	total_cost_usd?: number;
	num_turns?: number;
	modelUsage?: ModelUsage;
};
export const TOKEN_TYPES = [
	"input",
	"output",
	"cache_read",
	"cache_write",
] as const;
export type Usage = Record<(typeof TOKEN_TYPES)[number], number>;

/** modelUsage summed over models: it covers subagents and compaction, unlike `usage`. */
export const usageOf = (r: Result): Usage => {
	const u = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
	for (const m of Object.values(r.modelUsage ?? {})) {
		u.input += m.inputTokens ?? 0;
		u.output += m.outputTokens ?? 0;
		u.cache_read += m.cacheReadInputTokens ?? 0;
		u.cache_write += m.cacheCreationInputTokens ?? 0;
	}
	return u;
};

export const parseResult = (text: string): Result | undefined => {
	try {
		const r = JSON.parse(text);
		return r && typeof r === "object" ? r : undefined;
	} catch {
		return undefined;
	}
};

type Row = {
	run_id: string;
	task: Task;
	arm: string;
	rep: number;
	resolved: boolean;
	result: Result | undefined;
	wall_seconds?: number;
	exit_code: number;
};
// results.csv: each column once, in order. Token and cost cells stay empty without a -p JSON.
const COLUMNS: [string, (r: Row) => unknown][] = [
	["run_id", (r) => r.run_id],
	["task", (r) => r.task.id],
	["source", (r) => r.task.source],
	["scored", (r) => r.task.scored],
	["known_easy", (r) => r.task.known_easy ?? false],
	["arm", (r) => r.arm],
	["rep", (r) => r.rep],
	["model", (r) => ARMS[r.arm].model],
	["resolved", (r) => r.resolved],
	["input_tokens", (r) => r.result && usageOf(r.result).input],
	["output_tokens", (r) => r.result && usageOf(r.result).output],
	["cache_read_tokens", (r) => r.result && usageOf(r.result).cache_read],
	["cache_write_tokens", (r) => r.result && usageOf(r.result).cache_write],
	["total_cost_usd", (r) => r.result?.total_cost_usd],
	["num_turns", (r) => r.result?.num_turns],
	["wall_seconds", (r) => r.wall_seconds?.toFixed(1)],
	["exit_code", (r) => r.exit_code],
];
export const CSV_HEADER = COLUMNS.map(([c]) => c).join(",");
/** One results.csv line. Ids are [a-zA-Z0-9_.-], so no quoting. */
export const csvLine = (r: Row) =>
	COLUMNS.map(([, cell]) => cell(r) ?? "").join(",");

/** Replaces each credential value with [REDACTED]; seen tells whether one was there. */
export const redact = (text: string, secrets: string[]) => {
	let seen = false;
	for (const s of secrets)
		if (text.includes(s)) {
			seen = true;
			text = text.replaceAll(s, "[REDACTED]");
		}
	return { text, seen };
};

/**
 * Redacts the run-level files the sandbox wrote, in place: the proxy log (agent code can put
 * the token into a denied URL) and every otel file, rotated ones too (it can POST the token).
 * Tells whether a credential was there.
 */
export const redactRunFiles = (runDir: string, secrets: string[]) => {
	const otel = join(runDir, "otel");
	const files = [
		join(runDir, "proxy-access.log"),
		...(existsSync(otel)
			? readdirSync(otel)
					.filter((f) => /^otel.*\.jsonl$/.test(f))
					.map((f) => join(otel, f))
			: []),
	];
	let seen = false;
	for (const f of files) {
		if (!existsSync(f)) continue;
		const r = redact(readFileSync(f, "utf8"), secrets);
		if (r.seen) {
			writeFileSync(f, r.text);
			seen = true;
		}
	}
	return seen;
};

/** A path docker cp'd out of a container, read only when it is a regular file: a symlink or a directory is no file. */
export const readCopied = (path: string) => {
	try {
		return lstatSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
};

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** A fresh 0755 host dir to docker cp into a container; the agent user must be able to read it. */
const stageDir = () => {
	const d = mkdtempSync(join(tmpdir(), "orca-bench-"));
	chmodSync(d, 0o755);
	return d;
};

const JUNIT_REPORT = "/tmp/bench-junit.xml";
// Per source: where the test report lands, how to ask for it, and how to read it.
const REPORTS = {
	actual: {
		path: VITEST_REPORT,
		cmd: (t: Task) => t.test_cmd,
		parse: (text: string) => parseResults("actual", text),
	},
	"swe-rebench": {
		path: JUNIT_REPORT,
		cmd: (t: Task) =>
			`${t.test_cmd} -o junit_family=xunit1 --junitxml=${JUNIT_REPORT}`,
		parse: parseJunit,
	},
};

/**
 * Grades a model patch in a fresh offline container: the model patch, the task's test files
 * reset to base and test_patch on top, then test_cmd. Outcomes come only from the report
 * file copied out, never from the console, which the agent's code can write to.
 */
export function grade(
	t: Task,
	img: Image,
	patch: string,
	dir: string,
	clean: (text: string) => string,
) {
	const report = REPORTS[t.source];
	const script = [
		"git config --global --add safe.directory '*'",
		"if [ -s /grade/model.patch ]; then git apply --binary /grade/model.patch || { echo 'model patch did not apply' >&2; exit 97; }; fi",
		...filesOf(t.test_patch).map(
			({ path }) =>
				`git checkout -q ${t.base_commit} -- ${quote(path)} 2>/dev/null || rm -f ${quote(path)}`,
		),
		"git apply /grade/test.patch || { echo 'test patch did not apply' >&2; exit 98; }",
		`timeout -k 10 ${GRADE_TIMEOUT} bash -c ${quote(report.cmd(t))}`,
	].join("\n");
	const name = `orca-bench-grade-${randomBytes(4).toString("hex")}`;
	const stage = stageDir();
	writeFileSync(join(stage, "model.patch"), patch);
	writeFileSync(join(stage, "test.patch"), t.test_patch);
	const reportFile = join(dir, basename(report.path));
	try {
		must([
			"docker",
			"create",
			"--name",
			name,
			"--network",
			"none",
			...LIMITS,
			...platform(t),
			"--entrypoint",
			"bash",
			img.tag,
			"-c",
			script,
		]);
		must(["docker", "cp", stage, `${name}:/grade`]);
		const r = docker(
			["start", "-a", name],
			undefined,
			undefined,
			GRADE_TIMEOUT + 30,
		);
		writeFileSync(join(dir, "test.log"), clean(`${r.out}\n${r.err}`));
		docker(["cp", `${name}:${report.path}`, reportFile]);
		const text = readCopied(reportFile);
		const results = report.parse(text ?? "");
		return {
			exit_code: r.code,
			model_patch_applied: r.code !== 97,
			report: text !== undefined,
			resolved: r.code !== 97 && r.code !== 98 && resolved(t, results),
		};
	} finally {
		docker(["rm", "-f", name]);
		rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * The model patch from the run container: git add, then a diff written in the container and
 * copied out, so a huge diff can't overflow a pipe buffer. A failing or throwing step (the
 * 60 s git cap, docker cp) is a patch error: the paid run still gets graded and its row.
 */
export function takePatch(
	git: (args: string[]) => { code: number | null; err: string },
	copyOut: (inside: string, to: string) => void,
	dir: string,
	base: string,
): { patch?: string; error?: string } {
	const inside = `/tmp/bench-${randomBytes(4).toString("hex")}.patch`;
	const copied = join(dir, "model.patch.copied");
	try {
		const add = git(["add", "-A"]);
		const diff = add.code
			? add
			: git([
					"diff",
					"--cached",
					"--binary",
					"--no-ext-diff",
					"--no-textconv",
					`--output=${inside}`,
					base,
				]);
		if (diff.code) return { error: diff.err.trim().slice(-1000) };
		copyOut(inside, copied);
		const text = readCopied(copied);
		return text === undefined
			? { error: "the diff file was not a file" }
			: { patch: text };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	} finally {
		rmSync(copied, { recursive: true, force: true });
	}
}

/** What every record.json starts with, a normal one or an error one. */
const recordHeader = (runId: string, t: Task, arm: string, rep: number) => ({
	run_id: runId,
	task: t.id,
	arm,
	rep,
	model: ARMS[arm].model,
	timestamp: new Date().toISOString(),
});

type RunOptions = {
	runId: string;
	runDir: string;
	timeout: number;
	armFile: { text: string; sha256: string } | null;
	claudeBin: string | null;
	credential: Record<string, string>;
	// bench marker's prompt: run it (see planArm) and return the -p JSON, with no diff, grading, record or row.
	marker?: string;
};

/**
 * One task × arm × rep: claude -p in a fresh container on the sandbox network, then grading.
 * Returns its results.csv line, or with a marker prompt the redacted -p JSON.
 */
export async function runOne(
	t: Task,
	arm: string,
	rep: number,
	img: Image,
	o: RunOptions,
) {
	const dir = join(o.runDir, t.id, arm, String(rep));
	mkdirSync(dir, { recursive: true });
	const p = planArm({
		arm,
		armPrompt: o.armFile?.text ?? null,
		task: t,
		rep,
		runId: o.runId,
		cwd: img.cwd,
		marker: o.marker,
	});
	const stage = stageDir();
	for (const [path, text] of Object.entries(p.files)) {
		const f = join(stage, relative(IN, path));
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
	}
	let bin = "claude";
	if (o.claudeBin) {
		copyFileSync(o.claudeBin, join(stage, "claude"));
		chmodSync(join(stage, "claude"), 0o755);
		bin = `${IN}/claude`;
	}
	const env = { ...taskEnv(), ...p.env };
	const argv = [bin, ...p.argv];
	const name = `orca-bench-run-${randomBytes(4).toString("hex")}`;
	let credential_seen = false;
	const clean = (text: string) => {
		const r = redact(text, Object.values(o.credential));
		credential_seen ||= r.seen;
		return r.text;
	};
	let exit_code: number;
	let wall_seconds: number;
	let stdout: string;
	let patch = "";
	let patchError: string | undefined;
	try {
		must([
			"docker",
			"run",
			"-d",
			"--name",
			name,
			"--network",
			NETWORK,
			...LIMITS,
			...platform(t),
			"--entrypoint",
			"sleep",
			img.tag,
			"infinity",
		]);
		must(["docker", "cp", stage, `${name}:${IN}`]);
		const start = performance.now();
		// The credential goes in as -e NAME: its value is only in the docker CLI's env.
		const r = docker(
			[
				"exec",
				"-i",
				"-u",
				"agent",
				"-w",
				p.cwd,
				...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
				...Object.keys(o.credential).flatMap((k) => ["-e", k]),
				name,
				"timeout",
				"-k",
				"10",
				String(o.timeout),
				...argv,
			],
			p.stdin,
			o.credential,
			o.timeout + 30,
		);
		// Ctrl-C reaches docker too, which may exit 0. Yield first, so a pending SIGINT runs
		// withSandbox's handler (teardown, exit 130) before any diff, grading or row.
		await yieldToSignals();
		wall_seconds = (performance.now() - start) / 1000;
		exit_code = r.code;
		stdout = clean(r.out);
		writeFileSync(join(dir, "result.json"), stdout);
		writeFileSync(join(dir, "claude.stderr.log"), clean(r.err));
		if (o.marker !== undefined) return stdout;
		// The repo is the agent's: no fsmonitor or hook it set may run.
		const git = (args: string[]) =>
			docker(
				[
					"exec",
					"-u",
					"agent",
					"-w",
					p.cwd,
					name,
					"git",
					"-c",
					"core.fsmonitor=false",
					"-c",
					"core.hooksPath=/dev/null",
					...args,
				],
				undefined,
				undefined,
				60,
			);
		const taken = takePatch(
			git,
			(inside, to) => must(["docker", "cp", `${name}:${inside}`, to]),
			dir,
			t.base_commit,
		);
		patchError = taken.error;
		patch = clean(taken.patch ?? "");
	} finally {
		docker(["rm", "-f", name]);
		rmSync(stage, { recursive: true, force: true });
	}
	writeFileSync(join(dir, "model.patch"), patch);
	// A paid run keeps its record and row even when grading breaks.
	let graded: ReturnType<typeof grade> | { error: string; resolved: false };
	try {
		graded = grade(t, img, patch, dir, clean);
	} catch (e) {
		graded = {
			error: clean(e instanceof Error ? e.message : String(e)),
			resolved: false,
		};
	}
	// On Ctrl-C, docker start -a returns 0 with no report; stop here rather than write an unresolved row.
	await yieldToSignals();
	const result = parseResult(stdout);
	writeFileSync(
		join(dir, "record.json"),
		`${JSON.stringify(
			{
				...recordHeader(o.runId, t, arm, rep),
				images: img.images,
				cli_version: img.cli_version,
				claude_bin: o.claudeBin
					? { fake: true, sha256: sha256(readFileSync(o.claudeBin)) }
					: null,
				arm_file: ARMS[arm].appendPrompt
					? {
							sha256: o.armFile?.sha256,
							mechanism: p.argv.find((a) => a.startsWith("--append-system")),
						}
					: null,
				argv,
				env,
				credential_env: Object.keys(o.credential),
				max_turns: MAX_TURNS,
				timeout_seconds: o.timeout,
				exit_code,
				wall_seconds,
				session_id: result?.session_id,
				patch_error: patchError && clean(patchError),
				credential_seen,
				grading: graded,
			},
			null,
			2,
		)}\n`,
	);
	return csvLine({
		run_id: o.runId,
		task: t,
		arm,
		rep,
		resolved: graded.resolved,
		result,
		wall_seconds,
		exit_code,
	});
}

type RunRequest = {
	arms: string[];
	tasks: Task[];
	reps: number;
	timeout: number;
	armBFile?: string;
	claudeBin?: string;
	// More identical runs of one arm on one task, `reps` in all, when that task and arm are in the run.
	spread?: { task: string; arm: string; reps: number };
};

/** Every task × arm × rep, then the spread's extra reps. */
export function planRuns(
	o: Pick<RunRequest, "arms" | "tasks" | "reps" | "spread">,
) {
	const cells = o.tasks.flatMap((t) =>
		o.arms.flatMap((arm) =>
			Array.from({ length: o.reps }, (_, i) => ({ t, arm, rep: i + 1 })),
		),
	);
	const s = o.spread;
	const t = s && o.tasks.find((x) => x.id === s.task);
	if (s && t && o.arms.includes(s.arm))
		for (let rep = o.reps + 1; rep <= s.reps; rep++)
			cells.push({ t, arm: s.arm, rep });
	return cells;
}

/**
 * Everything a run checks before it builds an image: known arms (once each), arm B's file
 * (read once, not empty), and the credential. A fake claude gets no credential.
 */
export function prepare(o: RunRequest) {
	const arms = [...new Set(o.arms)];
	const unknown = arms.filter((a) => !ARMS[a]);
	if (unknown.length) throw new Error(`Unknown arms: ${unknown.join(", ")}`);
	let armFile: RunOptions["armFile"] = null;
	if (arms.some((a) => ARMS[a].appendPrompt)) {
		if (!o.armBFile)
			throw new Error("arm B needs --arm-b-file <path to arm-b/AGENTS.md>");
		const text = readFileSync(o.armBFile, "utf8");
		if (!text.trim()) throw new Error(`${o.armBFile} is empty`);
		armFile = { text, sha256: sha256(text) };
	}
	if (o.claudeBin && !existsSync(o.claudeBin))
		throw new Error(`${o.claudeBin} does not exist`);
	const credential: Record<string, string> = o.claudeBin
		? {}
		: credentialEnv(process.env.BENCH_CREDENTIAL);
	// Bun gives an exported variable precedence over --env-file and can't say which one it read.
	const name = Object.keys(credential)[0];
	const notice = !name
		? "bench run: no credential, --claude-bin is a dry run"
		: `bench run: ${name} from BENCH_CREDENTIAL (an exported BENCH_CREDENTIAL beats .env.bench)${name === "ANTHROPIC_API_KEY" ? "; an API key bills per token" : ""}`;
	return { arms, armFile, credential, notice };
}

/** bench run: every task × arm × rep inside one sandbox. Returns the run dir. */
export async function benchRun(o: RunRequest) {
	const { arms, armFile, credential, notice } = prepare(o);
	console.error(notice);
	const runId = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(RUNS_DIR, runId);
	// Before the sandbox: image builds need the network, the runs do not.
	const images = new Map(o.tasks.map((t) => [t.id, agentImage(t)]));
	mkdirSync(runDir, { recursive: true });
	const csv = join(runDir, "results.csv");
	writeFileSync(csv, `${CSV_HEADER}\n`);
	// withSandbox's Ctrl-C handler exits the process; "exit" listeners still run, synchronously.
	const redactOnExit = () => redactRunFiles(runDir, Object.values(credential));
	process.once("exit", redactOnExit);
	await withSandbox(runDir, async () => {
		for (const { t, arm, rep } of planRuns({ ...o, arms })) {
			let line: string;
			try {
				line = await runOne(t, arm, rep, images.get(t.id) as Image, {
					runId,
					runDir,
					timeout: o.timeout,
					armFile,
					claudeBin: o.claudeBin ?? null,
					credential,
				});
			} catch (e) {
				// One broken run must not cost the rest of the matrix.
				const error = e instanceof Error ? e.message : String(e);
				const dir = join(runDir, t.id, arm, String(rep));
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "record.json"),
					`${JSON.stringify(
						{
							...recordHeader(runId, t, arm, rep),
							error: redact(error, Object.values(credential)).text,
						},
						null,
						2,
					)}\n`,
				);
				line = csvLine({
					run_id: runId,
					task: t,
					arm,
					rep,
					resolved: false,
					result: undefined,
					exit_code: -1,
				});
			}
			appendFileSync(csv, `${line}\n`);
			console.error(line);
			await yieldToSignals();
		}
		// The collector's file exporter flushes every second.
		await new Promise((r) => setTimeout(r, 3000));
		docker([
			"cp",
			`${PROXY}:/var/log/squid/access.log`,
			join(runDir, "proxy-access.log"),
		]);
	});
	process.off("exit", redactOnExit);
	const credential_seen = redactOnExit();
	writeFileSync(
		join(runDir, "run.json"),
		`${JSON.stringify({ run_id: runId, credential_seen }, null, 2)}\n`,
	);
	return runDir;
}
