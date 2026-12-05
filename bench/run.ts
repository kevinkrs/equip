import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { planWorker, WRITE } from "#/executor/claude-code";
import { credentialEnv, NETWORK, PROXY, taskEnv, withSandbox } from "./sandbox";
import { docker, must } from "./sh";
import {
	DOCKERFILE,
	parseJunit,
	parseResults,
	resolved,
	type Task,
	type TestResult,
} from "./task";

/** An arm is a model plus an optional appended prompt; nothing else differs. C is in the table, not in the pilot set. */
export const ARMS: Record<string, { model: string; appendPrompt: boolean }> = {
	A: { model: "claude-sonnet-5-5", appendPrompt: false },
	"A-light": { model: "claude-haiku-5-5", appendPrompt: false },
	B: { model: "claude-sonnet-5-5", appendPrompt: true },
	C: { model: "claude-fable-5-2", appendPrompt: false },
};
export const ARM_B_MECHANISM = "--append-system-prompt-file";
export const MAX_TURNS = 100;
export const RUNS_DIR = ".bench/runs";
// In the run container: the settings and prompt files, and a fake claude when one is given.
const IN = "/bench";
const GRADE_TIMEOUT = 600;
const AGENT_DOCKERFILE = fileURLToPath(
	new URL("images/agent/Dockerfile", import.meta.url),
);
const sha256 = (data: string | Buffer) =>
	createHash("sha256").update(data).digest("hex");

/** The claude -p process for one task × arm × rep, with the executor's isolation flags. */
export function planArm(o: {
	arm: string;
	armPrompt: string | null;
	task: Task;
	rep: number;
	runId: string;
	cwd: string;
	maxTurns: number;
}) {
	const arm = ARMS[o.arm];
	if (!arm) throw new Error(`unknown arm ${o.arm}`);
	if (arm.appendPrompt && o.armPrompt === null)
		throw new Error(`arm ${o.arm} needs --arm-b-file`);
	return planWorker({
		stage: "bench",
		agent: `arm-${o.arm.toLowerCase()}`,
		model: arm.model,
		tools: WRITE,
		maxTurns: o.maxTurns,
		prompt: arm.appendPrompt ? o.armPrompt : null,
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

export const CSV_COLUMNS = [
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
] as const;

/** One results.csv line. Token and cost cells stay empty when there is no -p JSON. Ids are [a-zA-Z0-9_.-], so no quoting. */
export const csvLine = (r: {
	run_id: string;
	task: Task;
	arm: string;
	rep: number;
	resolved: boolean;
	result: Result | undefined;
	wall_seconds: number;
	exit_code: number;
}) => {
	const u = r.result && usageOf(r.result);
	const cells: Record<(typeof CSV_COLUMNS)[number], unknown> = {
		run_id: r.run_id,
		task: r.task.id,
		source: r.task.source,
		scored: r.task.scored,
		known_easy: r.task.known_easy ?? false,
		arm: r.arm,
		rep: r.rep,
		model: ARMS[r.arm].model,
		resolved: r.resolved,
		input_tokens: u?.input,
		output_tokens: u?.output,
		cache_read_tokens: u?.cache_read,
		cache_write_tokens: u?.cache_write,
		total_cost_usd: r.result?.total_cost_usd,
		num_turns: r.result?.num_turns,
		wall_seconds: r.wall_seconds.toFixed(1),
		exit_code: r.exit_code,
	};
	return CSV_COLUMNS.map((c) => cells[c] ?? "").join(",");
};

export const platform = (t: Task) =>
	t.source === "swe-rebench" ? ["--platform", "linux/amd64"] : [];

/** Builds the Actual image or pulls the SWE-rebench one, unless it is already local. */
export const ensureImage = (t: Task) => {
	if (!docker(["image", "inspect", t.image]).code) return;
	console.error(`${t.id}: getting image ${t.image}`);
	if (t.source === "swe-rebench")
		must(["docker", "pull", "-q", ...platform(t), t.image]);
	else
		must(
			[
				"docker",
				"build",
				"-q",
				"-t",
				t.image,
				"--build-arg",
				`BASE_COMMIT=${t.base_commit}`,
				"-",
			],
			readFileSync(DOCKERFILE, "utf8"),
		);
};

const inspect = (image: string) =>
	JSON.parse(must(["docker", "image", "inspect", image]))[0] as {
		Id: string;
		RepoDigests: string[];
		Config: { WorkingDir: string };
	};

/** The task image plus the agent layer, tagged by base image id and Dockerfile hash. Builds need the network. */
export const agentImage = (t: Task) => {
	ensureImage(t);
	const base = inspect(t.image);
	const dockerfile = readFileSync(AGENT_DOCKERFILE, "utf8");
	const tag = `orca-bench/agent:${base.Id.slice(7, 19)}-${sha256(dockerfile).slice(0, 12)}`;
	if (docker(["image", "inspect", tag]).code) {
		console.error(`${t.id}: building ${tag}`);
		must(
			[
				"docker",
				"build",
				"-q",
				...platform(t),
				"-t",
				tag,
				"--build-arg",
				`BASE=${t.image}`,
				"-",
			],
			dockerfile,
		);
	}
	const agent = inspect(tag);
	return {
		tag,
		cwd: agent.Config.WorkingDir,
		cli_version: must([
			"docker",
			"run",
			"--rm",
			"--network",
			"none",
			...platform(t),
			"--entrypoint",
			"claude",
			tag,
			"--version",
		]).trim(),
		images: {
			base: { ref: t.image, id: base.Id, repo_digests: base.RepoDigests },
			agent: { ref: tag, id: agent.Id },
		},
	};
};
type Image = ReturnType<typeof agentImage>;

const LIMITS = ["--memory", "4g", "--pids-limit", "1024"];
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** A fresh 0755 host dir to docker cp into a container; the agent user must be able to read it. */
const stageDir = () => {
	const d = mkdtempSync(join(tmpdir(), "orca-bench-"));
	chmodSync(d, 0o755);
	return d;
};

/**
 * Grades a model patch in a fresh offline container: the model patch, the task's test files
 * reset to base and test_patch on top, then test_cmd. Outcomes come only from the report
 * file copied out, never from the console, which the agent's code can write to.
 */
export function grade(t: Task, img: Image, patch: string, dir: string) {
	const report =
		t.source === "actual" ? "/tmp/vitest.json" : "/tmp/bench-junit.xml";
	const cmd =
		t.source === "actual"
			? t.test_cmd
			: `${t.test_cmd} -o junit_family=xunit1 --junitxml=${report}`;
	const testFiles = [
		...t.test_patch.matchAll(/^diff --git a\/\S+ b\/(\S+)/gm),
	].map((m) => m[1]);
	const script = [
		"git config --global --add safe.directory '*'",
		"if [ -s /grade/model.patch ]; then git apply --binary /grade/model.patch || { echo 'model patch did not apply' >&2; exit 97; }; fi",
		...testFiles.map(
			(f) =>
				`git checkout -q ${t.base_commit} -- ${quote(f)} 2>/dev/null || rm -f ${quote(f)}`,
		),
		"git apply /grade/test.patch || { echo 'test patch did not apply' >&2; exit 98; }",
		`timeout -k 10 ${GRADE_TIMEOUT} bash -c ${quote(cmd)}`,
	].join("\n");
	const name = `orca-bench-grade-${randomBytes(4).toString("hex")}`;
	const stage = stageDir();
	writeFileSync(join(stage, "model.patch"), patch);
	writeFileSync(join(stage, "test.patch"), t.test_patch);
	const reportFile = join(
		dir,
		`report${t.source === "actual" ? ".json" : ".xml"}`,
	);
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
		const r = docker(["start", "-a", name]);
		writeFileSync(join(dir, "test.log"), `${r.out}\n${r.err}`);
		const copied = !docker(["cp", `${name}:${report}`, reportFile]).code;
		const text = copied ? readFileSync(reportFile, "utf8") : "";
		const results: TestResult[] =
			t.source === "actual" ? parseResults("actual", text) : parseJunit(text);
		return {
			exit_code: r.code,
			model_patch_applied: r.code !== 97,
			report: copied,
			resolved: r.code !== 97 && r.code !== 98 && resolved(t, results),
		};
	} finally {
		docker(["rm", "-f", name]);
		rmSync(stage, { recursive: true, force: true });
	}
}

type RunOptions = {
	runId: string;
	runDir: string;
	timeout: number;
	maxTurns: number;
	armFile: { text: string; sha256: string } | null;
	claudeBin: string | null;
	credential: Record<string, string>;
};

/** One task × arm × rep: claude -p in a fresh container on the sandbox network, then grading. */
export function runOne(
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
		maxTurns: o.maxTurns,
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
	let exit_code: number;
	let wall_seconds: number;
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
		);
		wall_seconds = (performance.now() - start) / 1000;
		exit_code = r.code;
		writeFileSync(join(dir, "result.json"), r.out);
		writeFileSync(join(dir, "claude.stderr.log"), r.err);
		const git = (args: string[]) =>
			docker(["exec", "-u", "agent", "-w", p.cwd, name, "git", ...args]);
		const add = git(["add", "-A"]);
		const diff = add.code
			? add
			: git([
					"diff",
					"--cached",
					"--binary",
					"--no-ext-diff",
					"--no-textconv",
					t.base_commit,
				]);
		if (diff.code) patchError = diff.err.trim().slice(-1000);
		else patch = diff.out;
	} finally {
		docker(["rm", "-f", name]);
		rmSync(stage, { recursive: true, force: true });
	}
	writeFileSync(join(dir, "model.patch"), patch);
	const graded = grade(t, img, patch, dir);
	const result = parseResult(readFileSync(join(dir, "result.json"), "utf8"));
	writeFileSync(
		join(dir, "record.json"),
		`${JSON.stringify(
			{
				run_id: o.runId,
				task: t.id,
				arm,
				rep,
				model: ARMS[arm].model,
				timestamp: new Date().toISOString(),
				images: img.images,
				cli_version: img.cli_version,
				claude_bin: o.claudeBin
					? { fake: true, sha256: sha256(readFileSync(o.claudeBin)) }
					: null,
				arm_file: ARMS[arm].appendPrompt
					? { sha256: o.armFile?.sha256, mechanism: ARM_B_MECHANISM }
					: null,
				argv,
				env,
				credential_env: Object.keys(o.credential),
				max_turns: o.maxTurns,
				timeout_seconds: o.timeout,
				exit_code,
				wall_seconds,
				session_id: result?.session_id,
				patch_error: patchError,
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

/** bench run: every task × arm × rep inside one sandbox. Returns the run dir. */
export async function benchRun(o: {
	arms: string[];
	tasks: Task[];
	reps: number;
	timeout: number;
	armBFile?: string;
	claudeBin?: string;
}) {
	const unknown = o.arms.filter((a) => !ARMS[a]);
	if (unknown.length) throw new Error(`Unknown arms: ${unknown.join(", ")}`);
	if (o.arms.some((a) => ARMS[a].appendPrompt) && !o.armBFile)
		throw new Error("arm B needs --arm-b-file <path to arm-b/AGENTS.md>");
	if (o.claudeBin && !existsSync(o.claudeBin))
		throw new Error(`${o.claudeBin} does not exist`);
	const credential = credentialEnv(process.env.BENCH_CREDENTIAL);
	const armText = o.armBFile && readFileSync(o.armBFile, "utf8");
	const runId = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(RUNS_DIR, runId);
	// Before the sandbox: image builds need the network, the runs do not.
	const images = new Map(o.tasks.map((t) => [t.id, agentImage(t)]));
	mkdirSync(runDir, { recursive: true });
	const csv = join(runDir, "results.csv");
	writeFileSync(csv, `${CSV_COLUMNS.join(",")}\n`);
	await withSandbox(runDir, async () => {
		for (const t of o.tasks)
			for (const arm of o.arms)
				for (let rep = 1; rep <= o.reps; rep++) {
					const line = runOne(t, arm, rep, images.get(t.id) as Image, {
						runId,
						runDir,
						timeout: o.timeout,
						maxTurns: MAX_TURNS,
						armFile:
							o.armBFile && armText
								? { text: armText, sha256: sha256(armText) }
								: null,
						claudeBin: o.claudeBin ?? null,
						credential,
					});
					appendFileSync(csv, `${line}\n`);
					console.error(line);
					// spawnSync blocks the event loop; let a Ctrl-C reach withSandbox between runs.
					await new Promise((r) => setImmediate(r));
				}
		// The collector's file exporter flushes every second.
		await new Promise((r) => setTimeout(r, 3000));
		docker([
			"cp",
			`${PROXY}:/var/log/squid/access.log`,
			join(runDir, "proxy-access.log"),
		]);
	});
	return runDir;
}
