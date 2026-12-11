import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	cpSync,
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
import { fileURLToPath } from "node:url";
import {
	parseResult,
	planWorker,
	type Result,
	WRITE,
} from "#/executor/claude-code";
import { collectorUsage } from "./cost";
import {
	HEAVY_DIR,
	HEAVY_HOME,
	heavyPlugins,
	heavyReply,
	heavySetup,
	MAX_REPLIES,
	mergeResults,
	REPLIES,
	STUBS,
	treeHash,
} from "./heavy";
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
import { timedOut } from "./tokens";

/**
 * A Claude Code arm is a model plus an optional appended prompt; nothing else differs. C is in
 * the table, not in the pilot set. D and D-tier run the equip CLI: triage, then equip run, whose setup picks
 * the models. D-triage only triages, so its setups can be compared without paying for runs.
 * E runs the /equip plugin: an Opus lead runs the skill from the task's fixed session triage.
 */
export const ARMS: Record<
	string,
	{
		model: string;
		appendPrompt: boolean;
		cli?: { tierOnly: boolean; triageOnly?: boolean };
		equip?: true;
		// Plain Claude Code has the Agent tool; these arms keep it, with a spend cap per run.
		agents?: { budgetUsd: number };
		// Arm H: the developer's own configuration from HEAVY_DIR, and scripted replies.
		heavy?: true;
	}
> = {
	A: { model: "claude-sonnet-5-5", appendPrompt: false },
	"A-light": { model: "claude-haiku-5-5", appendPrompt: false },
	B: { model: "claude-sonnet-5-5", appendPrompt: true },
	C: { model: "claude-fable-5-2", appendPrompt: false },
	D: { model: "equip", appendPrompt: false, cli: { tierOnly: false } },
	"D-tier": { model: "equip", appendPrompt: false, cli: { tierOnly: true } },
	"D-triage": {
		model: "equip",
		appendPrompt: false,
		cli: { tierOnly: false, triageOnly: true },
	},
	E: {
		model: "claude-opus-5-5",
		appendPrompt: false,
		equip: true,
		agents: { budgetUsd: 12 },
	},
	P: {
		model: "claude-opus-5-5",
		appendPrompt: false,
		agents: { budgetUsd: 12 },
	},
	H: {
		model: "claude-opus-5-5",
		appendPrompt: false,
		agents: { budgetUsd: 12 },
		heavy: true,
	},
};
// bench marker's one call: Haiku, cheapest, since it only has to repeat a line of its prompt.
export const MARKER_MODEL = "claude-haiku-5-5";
// The caps, the same for every arm: turns, and wall-clock seconds per claude -p run.
export const MAX_TURNS = 100;
export const RUN_TIMEOUT = 1800;
export const RUNS_DIR = ".bench/runs";
// In the run container: the settings and prompt files, and a fake claude when one is given.
export const IN = "/bench";
const GRADE_TIMEOUT = 600;
export const sha256 = (data: string | Buffer) =>
	createHash("sha256").update(data).digest("hex");
// Arm D in the container: the equip binary and a fake claude in bin/, setup and run records in equip/.
const EQUIP_BIN = `${IN}/bin/equip`;
const EQUIP_DIR = `${IN}/equip`;
// Arm E: the lead's spend cap, subagents included, and its fixed triage per task: the assessment
// a session triage wrote, which `equip plan` turns into the setup.
export const TRIAGE_DIR = fileURLToPath(
	new URL("epics/triage", import.meta.url),
);
const PLUGIN_DIR = fileURLToPath(new URL("../plugin", import.meta.url));
const EQUIP_PROMPT = `This is a headless benchmark run: nobody answers questions.
- The ticket's triage is already done. Skip steps 3 and 4 of the /equip skill: run \`equip plan - < ${IN}/triage.json\` once from the repository root, take its JSON output as the plan, and continue at step 5. If it fails, stop.
- Every question the skill asks with AskUserQuestion is answered yes. Don't call AskUserQuestion; go on as after a yes.
- If the plan's \`clarify\` is true, there are no answers: add none and go on.`;

/** docker exec as agent in the run container, with the arm timeout. The credential goes in as -e NAME: its value is only in the docker CLI's env. */
export const execArgs = (o: {
	name: string;
	cwd: string;
	env: Record<string, string>;
	credential: string[];
	timeout: number;
	argv: string[];
}) => [
	"exec",
	"-i",
	"-u",
	"agent",
	"-w",
	o.cwd,
	...Object.entries(o.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
	...o.credential.flatMap((k) => ["-e", k]),
	o.name,
	"timeout",
	"-k",
	"10",
	String(o.timeout),
	...o.argv,
];

/** An arm D cell's equip run id, also its triage's service name suffix: a valid --run-id. */
export const equipCellId = (
	runId: string,
	task: string,
	arm: string,
	rep: number | string,
) => `${runId}-${task}-${arm}-${rep}`.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * Arm D's steps in the container: equip triage (skipped when the --setup seam gives the setup),
 * then equip run. The run id names the cell, so its claude processes' telemetry carries it as
 * equip.run_id, and the triage's spans carry it in their service name.
 */
export function planEquip(o: {
	arm: string;
	task: Task;
	rep: number;
	runId: string;
	seam: boolean;
	fake: boolean;
}) {
	const id = equipCellId(o.runId, o.task.id, o.arm, o.rep);
	const setup = `${EQUIP_DIR}/setup.json`;
	const run = [
		EQUIP_BIN,
		"run",
		setup,
		"--record-root",
		`${EQUIP_DIR}/runs`,
		"--run-id",
		id,
		...(ARMS[o.arm].cli?.tierOnly ? ["--tier-only"] : []),
	];
	const steps = [
		...(o.seam
			? []
			: [
					{
						name: "triage",
						argv: [
							EQUIP_BIN,
							"triage",
							"--out",
							setup,
							"--",
							o.task.problem_statement,
						],
						// Web search is off in the bench: its per-search fee is not in the token price.
						env: {
							...taskEnv(),
							EQUIP_WEB_SEARCH: "false",
							OTEL_SERVICE_NAME: `equip-triage-${id}`,
						},
					},
				]),
		...(ARMS[o.arm].cli?.triageOnly
			? []
			: [
					{
						name: "run",
						// equip run takes claude from PATH, so a fake one goes first on it.
						argv: o.fake
							? ["sh", "-c", `PATH=${IN}/bin:$PATH exec "$@"`, "sh", ...run]
							: run,
						env: taskEnv(),
					},
				]),
	];
	return { id, steps };
}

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
	heavyPlugins?: string[];
}) {
	const arm = ARMS[o.arm];
	const plain = o.marker === undefined;
	const equip = plain && !!arm.equip;
	const heavy = plain && !!arm.heavy;
	const p = planWorker({
		stage: "bench",
		agent: `arm-${o.arm.toLowerCase()}`,
		model: plain ? arm.model : MARKER_MODEL,
		tools: !plain
			? []
			: heavy
				? [...WRITE, "Agent", "Skill"]
				: arm.agents
					? [...WRITE, "Agent"]
					: WRITE,
		maxTurns: plain ? MAX_TURNS : 1,
		prompt:
			o.marker ??
			(arm.appendPrompt ? o.armPrompt : equip ? EQUIP_PROMPT : null),
		task: equip
			? `/equip:equip ${o.task.problem_statement}`
			: heavy
				? `${o.task.problem_statement}\n\nLet's go`
				: o.task.problem_statement,
		cwd: o.cwd,
		runDir: IN,
		// A fresh container per run, so this config dir is fresh too.
		// The heavy arm's configuration reads ~/.claude paths.
		configDir: heavy ? `${HEAVY_HOME}/.claude` : "/home/agent/claude-config",
		attributes: {
			"bench.run_id": o.runId,
			"bench.arm": o.arm,
			"bench.task": o.task.id,
			"bench.rep": String(o.rep),
		},
	});
	if (equip) p.argv.push("--plugin-dir", `${IN}/plugin`);
	if (heavy) {
		// The developer's user settings: CLAUDE.md and skills. Project settings stay off, as in every arm.
		p.argv[p.argv.indexOf("--setting-sources=")] = "--setting-sources=user";
		for (const name of o.heavyPlugins ?? [])
			p.argv.push("--plugin-dir", `${IN}/heavy/plugins/${name}`);
	}
	if (plain && arm.agents)
		p.argv.push("--max-budget-usd", String(arm.agents.budgetUsd));
	return p;
}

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

type Row = {
	run_id: string;
	task: Task;
	arm: string;
	rep: number;
	// Empty for an arm that isn't graded, so it never reads as a failed solve.
	resolved: boolean | undefined;
	result: Result | undefined;
	wall_seconds?: number;
	exit_code: number;
	// ok, off (the run record and the collector differ by more than 2%) or none (nothing to compare).
	cross_check?: string;
};
// results.csv: each column once, in order. Written row by row with the in-container tokens and
// cost; applyCollector then replaces them with the collector's.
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
	["cross_check", (r) => r.cross_check],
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
	const d = mkdtempSync(join(tmpdir(), "equip-bench-"));
	chmodSync(d, 0o755);
	return d;
};

/** A stage dir holding a plan's files at their paths under IN, and the fake claude when one is given; bin is the claude to run. */
export function stagePlan(
	files: Record<string, string>,
	claudeBin: string | null,
) {
	const stage = stageDir();
	for (const [path, text] of Object.entries(files)) {
		const f = join(stage, relative(IN, path));
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
	}
	if (!claudeBin) return { stage, bin: "claude" };
	copyFileSync(claudeBin, join(stage, "claude"));
	chmodSync(join(stage, "claude"), 0o755);
	return { stage, bin: `${IN}/claude` };
}

const JUNIT_REPORT = "/tmp/bench-junit.xml";
const DJANGO_REPORT = "/tmp/bench-django.log";
// Per source: where the test report lands, how to ask for it, and how to read it.
export const REPORTS = {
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
	// Django's runner writes its per-test lines to stderr.
	wagtail: {
		path: DJANGO_REPORT,
		cmd: (t: Task) => `${t.test_cmd} 2> ${DJANGO_REPORT}`,
		parse: (text: string) => parseResults("wagtail", text),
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
	const name = `equip-bench-grade-${randomBytes(4).toString("hex")}`;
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
	// Paths left out of the patch, such as Equip's .equip/ profile.
	exclude: string[] = [],
): { patch?: string; error?: string } {
	const inside = `/tmp/bench-${randomBytes(4).toString("hex")}.patch`;
	const copied = join(dir, "model.patch.copied");
	const paths = exclude.length
		? ["--", ".", ...exclude.map((p) => `:(exclude)${p}`)]
		: [];
	try {
		const add = git(["add", "-A", ...paths]);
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
					...paths,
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
	// Arms D: the equip binary for this task's image, and the --setup seam.
	equipBin?: string;
	setup?: string;
	dotenv?: string;
	// Arm H: the frozen configuration snapshot.
	heavy?: { sha256: string; plugins: string[] };
};

// SWE-rebench images are amd64; Actual's are built for the host.
const equipArch = (t: Task) =>
	platform(t).length || process.arch !== "arm64" ? "x64" : "arm64";

/** Compiles the equip CLI into one Linux executable for arch, once per bench run. */
const buildEquip = (arch: string) => {
	const out = `.bench/bin/equip-${arch}`;
	must([
		"bun",
		"build",
		fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
		"--compile",
		// A .env in the task repo is the task's, not equip's config.
		"--no-compile-autoload-dotenv",
		`--target=bun-linux-${arch}`,
		"--outfile",
		out,
	]);
	return out;
};

/** Runs the compiled equip with an unknown command in t's agent image, offline: it should print its usage and exit 2. */
export function equipStarts(t: Task) {
	const bin = buildEquip(equipArch(t));
	const img = agentImage(t);
	const name = `equip-bench-start-${randomBytes(4).toString("hex")}`;
	try {
		must([
			"docker",
			"create",
			"--name",
			name,
			"--network",
			"none",
			...platform(t),
			"--entrypoint",
			"/equip",
			img.tag,
			"bogus",
		]);
		must(["docker", "cp", bin, `${name}:/equip`]);
		return docker(["start", "-a", name], undefined, undefined, 120);
	} finally {
		docker(["rm", "-f", name]);
	}
}

/** Redacts every regular file under dir in place; tells whether a credential was there. */
export const redactTree = (dir: string, secrets: string[]): boolean => {
	let seen = false;
	if (!existsSync(dir)) return seen;
	// By hand, not readdir's recursive mode: that walks into symlinked dirs, out to the host.
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, e.name);
		if (e.isDirectory()) seen = redactTree(path, secrets) || seen;
		const text = e.isFile() ? readCopied(path) : undefined;
		if (text === undefined) continue;
		const r = redact(text, secrets);
		if (r.seen) {
			writeFileSync(path, r.text);
			seen = true;
		}
	}
	return seen;
};

/**
 * Arms D and D-tier: equip triage (unless the --setup seam gives the setup), then equip run, in a
 * fresh container on the sandbox network, each step under the arm timeout; then the patch
 * without .equip/, and grading. The run record is copied out for the cross-check.
 */
async function runEquip(
	t: Task,
	arm: string,
	rep: number,
	img: Image,
	o: RunOptions,
) {
	if (!o.equipBin) throw new Error(`arm ${arm} has no equip binary`);
	const dir = join(o.runDir, t.id, arm, String(rep));
	mkdirSync(dir, { recursive: true });
	const { id, steps } = planEquip({
		arm,
		task: t,
		rep,
		runId: o.runId,
		seam: !!o.setup,
		fake: !!o.claudeBin,
	});
	const stage = stageDir();
	mkdirSync(join(stage, "bin"));
	copyFileSync(o.equipBin, join(stage, "bin", "equip"));
	chmodSync(join(stage, "bin", "equip"), 0o755);
	if (o.claudeBin) {
		copyFileSync(o.claudeBin, join(stage, "bin", "claude"));
		chmodSync(join(stage, "bin", "claude"), 0o755);
	}
	// The agent user writes the setup and the run records here.
	const work = join(stage, "equip");
	mkdirSync(work);
	chmodSync(work, 0o777);
	if (o.setup) copyFileSync(o.setup, join(work, "setup.json"));
	// A fake claude has no credential, and equip run still wants an auth variable.
	const dry: Record<string, string> = o.claudeBin
		? { CLAUDE_CODE_OAUTH_TOKEN: "fake-claude" }
		: {};
	const name = `equip-bench-run-${randomBytes(4).toString("hex")}`;
	const secrets = Object.values(o.credential);
	let credential_seen = false;
	const clean = (text: string) => {
		const r = redact(text, secrets);
		credential_seen ||= r.seen;
		return r.text;
	};
	const ran: {
		name: string;
		argv: string[];
		env: Record<string, string>;
		exit_code: number;
		seconds: number;
	}[] = [];
	let patch = "";
	let patchError: string | undefined;
	const record = join(dir, "equip");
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
		if (o.dotenv)
			must([
				"docker",
				"exec",
				"-u",
				"agent",
				"-w",
				img.cwd,
				name,
				"sh",
				"-c",
				'printf %s "$1" > .env',
				"sh",
				o.dotenv,
			]);
		for (const s of steps) {
			const env = { ...s.env, ...dry };
			const start = performance.now();
			const r = docker(
				execArgs({
					name,
					cwd: img.cwd,
					env,
					credential: Object.keys(o.credential),
					timeout: o.timeout,
					argv: s.argv,
				}),
				undefined,
				o.credential,
				o.timeout + 30,
			);
			// As in runOne: a pending Ctrl-C runs its handler before any diff, grading or row.
			await yieldToSignals();
			ran.push({
				name: s.name,
				argv: s.argv,
				env,
				exit_code: r.code,
				seconds: (performance.now() - start) / 1000,
			});
			writeFileSync(join(dir, `${s.name}.stdout.log`), clean(r.out));
			writeFileSync(join(dir, `${s.name}.stderr.log`), clean(r.err));
			if (r.code) break;
		}
		docker(["cp", `${name}:${EQUIP_DIR}/.`, record]);
		credential_seen = redactTree(record, secrets) || credential_seen;
		const git = (args: string[]) =>
			docker(
				[
					"exec",
					"-u",
					"agent",
					"-w",
					img.cwd,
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
			[".equip"],
		);
		patchError = taken.error;
		patch = clean(taken.patch ?? "");
	} finally {
		docker(["rm", "-f", name]);
		rmSync(stage, { recursive: true, force: true });
	}
	writeFileSync(join(dir, "model.patch"), patch);
	let graded: ReturnType<typeof grade> | { error: string; resolved: false };
	try {
		graded = ARMS[arm].cli?.triageOnly
			? { error: "triage only: not graded", resolved: false }
			: grade(t, img, patch, dir, clean);
	} catch (e) {
		graded = {
			error: clean(e instanceof Error ? e.message : String(e)),
			resolved: false,
		};
	}
	await yieldToSignals();
	// The in-container numbers, kept as the cross-check for the collector's.
	const stagesDir = join(record, "runs", id, "stages");
	const stages = (existsSync(stagesDir) ? readdirSync(stagesDir) : [])
		.filter((f) => f.endsWith(".json"))
		.map((f) => parseResult(readCopied(join(stagesDir, f)) ?? ""));
	const setupText = readCopied(join(record, "setup.json"));
	const triage = setupText
		? (parseResult(setupText) as { triage?: Record<string, unknown> })?.triage
		: undefined;
	const sum = (k: "total_cost_usd" | "num_turns") =>
		stages.reduce((n, r) => n + (typeof r?.[k] === "number" ? r[k] : 0), 0);
	const last = ran.at(-1);
	const exit_code = last?.exit_code ?? -1;
	const wall_seconds = ran.reduce((n, s) => n + s.seconds, 0);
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
				equip: {
					run_id: id,
					tier_only: !!ARMS[arm].cli?.tierOnly,
					binary_sha256: sha256(readFileSync(o.equipBin)),
					setup: o.setup
						? { seam: true, sha256: sha256(readFileSync(o.setup)) }
						: { seam: false },
					web_search: "off",
					steps: ran,
					in_container: {
						claude_cost_usd: sum("total_cost_usd"),
						num_turns: sum("num_turns"),
						triage_input_tokens: triage?.inputTokens,
						triage_output_tokens: triage?.outputTokens,
					},
				},
				credential_env: Object.keys(o.credential),
				timeout_seconds: o.timeout,
				exit_code,
				wall_seconds,
				triage_seconds: ran.find((s) => s.name === "triage")?.seconds,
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
		resolved: ARMS[arm].cli?.triageOnly ? undefined : graded.resolved,
		result: {
			total_cost_usd: sum("total_cost_usd"),
			num_turns: sum("num_turns"),
		},
		wall_seconds,
		exit_code,
	});
}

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
	if (ARMS[arm]?.cli) return runEquip(t, arm, rep, img, o);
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
		heavyPlugins: o.heavy?.plugins,
	});
	const { stage, bin } = stagePlan(p.files, o.claudeBin);
	const equip = ARMS[arm].equip && o.marker === undefined;
	const triage = join(TRIAGE_DIR, `${t.id}.json`);
	if (equip) {
		if (!o.equipBin) throw new Error(`arm ${arm} has no equip binary`);
		mkdirSync(join(stage, "bin"));
		copyFileSync(o.equipBin, join(stage, "bin", "equip"));
		chmodSync(join(stage, "bin", "equip"), 0o755);
		cpSync(PLUGIN_DIR, join(stage, "plugin"), { recursive: true });
		copyFileSync(triage, join(stage, "triage.json"));
	}
	const heavy = ARMS[arm].heavy && o.marker === undefined;
	if (heavy) {
		if (!o.heavy) throw new Error(`arm ${arm} has no configuration snapshot`);
		cpSync(HEAVY_DIR, join(stage, "heavy"), { recursive: true });
		mkdirSync(join(stage, "bin"), { recursive: true });
		for (const [file, text] of Object.entries(STUBS)) {
			writeFileSync(join(stage, "bin", file), text);
			chmodSync(join(stage, "bin", file), 0o755);
		}
	}
	const env = { ...taskEnv(), ...p.env };
	// The skill runs equip from PATH; the heavy arm's stubs come first on it too.
	const wrap = (a: string[]) =>
		equip || heavy
			? ["sh", "-c", `PATH=${IN}/bin:$PATH exec "$@"`, "sh", bin, ...a]
			: [bin, ...a];
	const argv = wrap(p.argv);
	const replies: { reply: string; cost_usd?: number; guard?: true }[] = [];
	const name = `equip-bench-run-${randomBytes(4).toString("hex")}`;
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
	let patchFrom: string | undefined;
	let patchCandidates: { from: string; bytes: number }[] = [];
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
		if (heavy)
			must([
				"docker",
				"exec",
				"-u",
				"agent",
				name,
				"sh",
				"-c",
				heavySetup(IN, p.env.CLAUDE_CONFIG_DIR),
			]);
		const start = performance.now();
		// The credential goes in as -e NAME: its value is only in the docker CLI's env.
		const round = (a: string[], stdin: string, seconds: number) =>
			docker(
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
					String(seconds),
					...a,
				],
				stdin,
				o.credential,
				seconds + 30,
			);
		// The repo's files, refs, HEAD and worktrees: unchanged means the lead did nothing yet.
		// A failed or hung check counts as changed, so it ends the loop and the record is still written.
		const repoState = () => {
			try {
				const g = "git -c core.fsmonitor=false -c core.hooksPath=/dev/null";
				const s = docker(
					[
						"exec",
						"-u",
						"agent",
						"-w",
						p.cwd,
						name,
						"sh",
						"-c",
						`set -e; ${g} status --porcelain --untracked-files=all; ${g} for-each-ref; ${g} rev-parse HEAD; ${g} worktree list`,
					],
					undefined,
					undefined,
					60,
				);
				return s.code ? undefined : s.out;
			} catch {
				return undefined;
			}
		};
		const initialState = heavy ? repoState() : undefined;
		let r = round(argv, p.stdin, o.timeout);
		// Ctrl-C reaches docker too, which may exit 0. Yield first, so a pending SIGINT runs
		// withSandbox's handler (teardown, exit 130) before any diff, grading or row.
		await yieldToSignals();
		const outs = [r.out];
		const errs = [r.err];
		// Arm H: a lead that ends on a question gets the scripted reply, in the same session, within
		// what is left of the spend cap (resumed rounds don't count toward --max-budget-usd) and time.
		while (heavy && replies.length < MAX_REPLIES) {
			const last = parseResult(r.out);
			// A lead that stops before changing or committing anything is waiting, however it asked.
			// Once in a row only: a lead that rightly changes nothing isn't pushed into a change.
			const asked = r.code === 0 ? heavyReply(last?.result) : undefined;
			const guard =
				r.code === 0 &&
				!asked &&
				!replies.at(-1)?.guard &&
				initialState !== undefined &&
				repoState() === initialState;
			const reply = asked ?? (guard ? REPLIES.other : undefined);
			const sofar = mergeResults(outs.map((out) => parseResult(out)));
			const left =
				(ARMS[arm].agents?.budgetUsd ?? 0) - (sofar?.total_cost_usd ?? 0);
			const turns = MAX_TURNS - (sofar?.num_turns ?? 0);
			const seconds = Math.floor(
				o.timeout - (performance.now() - start) / 1000,
			);
			// One lead turn can start subagents, so a round needs room for more than one turn's spend.
			if (!reply || !last?.session_id || left < 2 || turns < 1 || seconds < 60)
				break;
			replies.push({
				reply,
				cost_usd: last.total_cost_usd,
				...(guard && { guard: true }),
			});
			const next = [...p.argv, "--resume", last.session_id];
			next[next.indexOf("--max-budget-usd") + 1] = left.toFixed(2);
			next[next.indexOf("--max-turns") + 1] = String(turns);
			r = round(wrap(next), reply, seconds);
			await yieldToSignals();
			outs.push(r.out);
			errs.push(r.err);
		}
		wall_seconds = (performance.now() - start) / 1000;
		exit_code = r.code;
		stdout = clean(
			heavy
				? (JSON.stringify(mergeResults(outs.map((out) => parseResult(out)))) ??
						r.out)
				: r.out,
		);
		writeFileSync(join(dir, "result.json"), stdout);
		if (heavy)
			writeFileSync(
				join(dir, "rounds.json"),
				clean(JSON.stringify({ replies, results: outs }, null, 2)),
			);
		writeFileSync(join(dir, "claude.stderr.log"), clean(errs.join("\n")));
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
		const copyOut = (inside: string, to: string) =>
			must(["docker", "cp", `${name}:${inside}`, to]);
		// The heavy configuration may finish in a git worktree. Each worktree is left out of the
		// checkout's patch (it would show as a gitlink), and the largest patch is the run's.
		const trees = heavy
			? git(["worktree", "list", "--porcelain"])
					.out.split("\n")
					.filter((l) => l.startsWith("worktree "))
					.map((l) => l.slice(9))
					.filter((w) => w !== p.cwd)
			: [];
		let taken: ReturnType<typeof takePatch> & { from?: string } = takePatch(
			git,
			copyOut,
			dir,
			t.base_commit,
			equip
				? [".equip"]
				: heavy
					? [
							".claude",
							...trees
								.filter((w) => w.startsWith(`${p.cwd}/`))
								.map((w) => relative(p.cwd, w)),
						]
					: [],
		);
		patchCandidates = [{ from: p.cwd, bytes: taken.patch?.length ?? 0 }];
		for (const path of trees) {
			const other = takePatch(
				(a) => git(["-C", path, ...a]),
				copyOut,
				dir,
				t.base_commit,
				[".claude"],
			);
			patchCandidates.push({ from: path, bytes: other.patch?.length ?? 0 });
			if ((other.patch?.length ?? 0) > (taken.patch?.length ?? 0))
				taken = { ...other, from: path };
		}
		patchError = taken.error;
		patchFrom = taken.from;
		patch = clean(taken.patch ?? "");
		// The lead's and its subagents' transcripts: the proof that the skill and its agents ran.
		if (equip || heavy) {
			docker([
				"cp",
				`${name}:${p.env.CLAUDE_CONFIG_DIR}/projects`,
				join(dir, "transcripts"),
			]);
			credential_seen =
				redactTree(join(dir, "transcripts"), Object.values(o.credential)) ||
				credential_seen;
		}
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
				equip: equip
					? {
							triage_sha256: sha256(readFileSync(triage)),
							budget_usd: ARMS[arm].agents?.budgetUsd,
						}
					: null,
				heavy: heavy
					? {
							config_sha256: o.heavy?.sha256,
							plugins: o.heavy?.plugins,
							budget_usd: ARMS[arm].agents?.budgetUsd,
							replies,
							patch_from: patchFrom,
							patch_candidates: patchCandidates,
						}
					: null,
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
	// Test seam for arms D: this setup instead of a paid triage.
	setup?: string;
	// Test seam for arms D: a .env written into the task repo before equip starts.
	dotenv?: string;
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
	const ids = new Map<string, string>();
	for (const c of cells.filter((c) => ARMS[c.arm]?.cli)) {
		const name = `${c.t.id}/${c.arm}/${c.rep}`;
		const id = equipCellId("", c.t.id, c.arm, c.rep);
		const other = ids.get(id);
		if (other)
			throw new Error(
				`${other} and ${name} share the equip run id ${id.slice(1)}`,
			);
		ids.set(id, name);
	}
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
	const missing = arms.some((a) => ARMS[a].equip)
		? o.tasks.filter((t) => !existsSync(join(TRIAGE_DIR, `${t.id}.json`)))
		: [];
	if (missing.length)
		throw new Error(
			`arm E has no fixed triage for ${missing.map((t) => t.id).join(", ")} in ${TRIAGE_DIR}`,
		);
	let heavy: RunOptions["heavy"];
	if (arms.some((a) => ARMS[a].heavy)) {
		if (!existsSync(join(HEAVY_DIR, "CLAUDE.md")))
			throw new Error(`arm H needs its configuration snapshot in ${HEAVY_DIR}`);
		heavy = {
			sha256: treeHash(HEAVY_DIR),
			plugins: heavyPlugins(HEAVY_DIR),
		};
		if (!heavy.plugins.length)
			throw new Error(
				`arm H's snapshot has no plugins in ${HEAVY_DIR}/plugins`,
			);
	}
	const cli = arms.some((a) => ARMS[a].cli);
	if (cli && o.setup && !existsSync(o.setup))
		throw new Error(`${o.setup} does not exist`);
	// A fake claude has no credential, and triage can't run without one.
	if (cli && o.claudeBin && !o.setup)
		throw new Error("arm D with --claude-bin needs --setup <setup.json>");
	const credential: Record<string, string> = o.claudeBin
		? {}
		: credentialEnv(process.env.BENCH_CREDENTIAL);
	if (cli && !o.setup && !credential.ANTHROPIC_API_KEY)
		throw new Error(
			"arm D needs an API key in BENCH_CREDENTIAL: its triage can't use an OAuth token",
		);
	// Bun gives an exported variable precedence over --env-file and can't say which one it read.
	const name = Object.keys(credential)[0];
	const notice = !name
		? "bench run: no credential, --claude-bin is a dry run"
		: `bench run: ${name} from BENCH_CREDENTIAL (an exported BENCH_CREDENTIAL beats .env.bench)${name === "ANTHROPIC_API_KEY" ? "; an API key bills per token" : ""}`;
	return { arms, armFile, credential, notice, heavy };
}

/** bench run: every task × arm × rep inside one sandbox. Returns the run dir. */
export async function benchRun(o: RunRequest) {
	const { arms, armFile, credential, notice, heavy } = prepare(o);
	console.error(notice);
	const runId = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(RUNS_DIR, runId);
	// Before the sandbox: image builds and the equip binaries need the network, the runs do not.
	const images = new Map(o.tasks.map((t) => [t.id, agentImage(t)]));
	const equipBins = arms.some((a) => ARMS[a].cli || ARMS[a].equip)
		? new Map(
				[...new Set(o.tasks.map(equipArch))].map((arch) => [
					arch,
					buildEquip(arch),
				]),
			)
		: undefined;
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
					equipBin: equipBins?.get(equipArch(t)),
					setup: o.setup,
					dotenv: o.dotenv,
					heavy,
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
	const cross_check_off = applyCollector(runDir);
	for (const cell of cross_check_off)
		console.error(`cross-check off: ${cell} (see its record.json)`);
	writeFileSync(
		join(runDir, "run.json"),
		`${JSON.stringify({ run_id: runId, credential_seen, cross_check_off }, null, 2)}\n`,
	);
	return runDir;
}

/**
 * Rewrites results.csv in place with every arm's tokens and cost taken from the
 * collector: a Claude Code arm's events by its bench attributes, an arm D's claude events by its
 * equip run id and its triage spans by their service name, priced per request (cost.ts). The
 * in-container numbers are a cross-check: a difference over 2% marks the row off and is noted
 * in record.json. Returns the cells marked off.
 */
export function applyCollector(runDir: string) {
	const otel = join(runDir, "otel");
	const files = Object.fromEntries(
		(existsSync(otel) ? readdirSync(otel) : [])
			.filter((f) => /^otel.*\.jsonl$/.test(f))
			.map((f) => [f, readFileSync(join(otel, f), "utf8")]),
	);
	const header = CSV_HEADER.split(",");
	const col = (c: string) => header.indexOf(c);
	const flagged: string[] = [];
	const lines = readFileSync(join(runDir, "results.csv"), "utf8")
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => {
			const cells = line.split(",");
			while (cells.length < header.length) cells.push("");
			const [run_id, task, arm, rep] = ["run_id", "task", "arm", "rep"].map(
				(c) => cells[col(c)],
			);
			const file = join(runDir, task, arm, rep, "record.json");
			const record = existsSync(file)
				? JSON.parse(readFileSync(file, "utf8"))
				: undefined;
			const details: string[] = [];
			let checked = false;
			const compare = (what: string, got: number, want: unknown) => {
				if (typeof want !== "number") return;
				checked = true;
				if (Math.abs(got - want) > 0.02 * want)
					details.push(`${what}: collector ${got} vs run record ${want}`);
			};
			let usage: ReturnType<typeof collectorUsage>;
			if (ARMS[arm]?.cli) {
				const id = equipCellId(run_id, task, arm, rep);
				// No equip section: the cell threw before its record, so nothing vouches for its usage.
				if (!record?.equip) details.push("no run record");
				const claude = collectorUsage(files, [`equip:${id}`]);
				const triage = collectorUsage(files, [`svc:equip-triage-${id}`]);
				const ic = record?.equip?.in_container ?? {};
				// A killed claude never wrote its result, so its record undercounts.
				if (
					claude.cost_usd_no_classifier !== undefined &&
					!(record && timedOut(record))
				)
					compare(
						"claude cost",
						claude.cost_usd_no_classifier,
						ic.claude_cost_usd,
					);
				const t = triage.tokens;
				// A triaged cell must have its spans: none at all is a miss, not a pass.
				if (record?.equip?.setup?.seam === false) {
					compare(
						"triage input tokens",
						t.input + t.cache_read + t.cache_write,
						ic.triage_input_tokens,
					);
					compare("triage output tokens", t.output, ic.triage_output_tokens);
				}
				usage = {
					tokens: {
						input: claude.tokens.input + t.input,
						output: claude.tokens.output + t.output,
						cache_read: claude.tokens.cache_read + t.cache_read,
						cache_write: claude.tokens.cache_write + t.cache_write,
					},
					cost_usd:
						claude.cost_usd === undefined || triage.cost_usd === undefined
							? undefined
							: claude.cost_usd + triage.cost_usd,
					cost_usd_no_classifier:
						claude.cost_usd_no_classifier === undefined ||
						triage.cost_usd_no_classifier === undefined
							? undefined
							: claude.cost_usd_no_classifier + triage.cost_usd_no_classifier,
					unpriced: [...claude.unpriced, ...triage.unpriced],
					requests: claude.requests + triage.requests,
				};
			} else {
				usage = collectorUsage(files, [
					`bench:${run_id}/${task}/${arm}/${rep}`,
				]);
				const result = readCopied(join(runDir, task, arm, rep, "result.json"));
				const own = result && parseResult(result)?.total_cost_usd;
				if (usage.cost_usd_no_classifier !== undefined)
					compare("cost", usage.cost_usd_no_classifier, own);
			}
			for (const m of usage.unpriced) details.push(`no price for model ${m}`);
			const status = details.length ? "off" : checked ? "ok" : "none";
			// No collector output for the cell: keep the in-container numbers rather than blank them.
			if (usage.requests > 0) {
				cells[col("input_tokens")] = String(usage.tokens.input);
				cells[col("output_tokens")] = String(usage.tokens.output);
				cells[col("cache_read_tokens")] = String(usage.tokens.cache_read);
				cells[col("cache_write_tokens")] = String(usage.tokens.cache_write);
				cells[col("total_cost_usd")] =
					usage.cost_usd !== undefined
						? String(Number(usage.cost_usd.toFixed(6)))
						: "";
			}
			cells[col("cross_check")] = status;
			if (record) {
				record.collector = { ...usage, cross_check: { status, details } };
				writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
			}
			if (status === "off") flagged.push(`${task}/${arm}/${rep}`);
			return cells.join(",");
		});
	writeFileSync(
		join(runDir, "results.csv"),
		`${[CSV_HEADER, ...lines].join("\n")}\n`,
	);
	return flagged;
}
