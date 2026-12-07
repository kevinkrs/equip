import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseSetup } from "#/lib/setup";
import { mustBeOutside, parseResult, planRun } from "./claude-code";

export type Row = {
	stage: string;
	agent: string;
	status: "ok" | "failed" | "skipped";
	exit: number | null;
	cost_usd: number | null;
	num_turns: number | null;
	// Why a process failed: the spawn error, the signal, the -p subtype or error result, the exit code.
	error: string | null;
};
export type RunSummary = {
	status: "running" | "ok" | "failed";
	// On a subscription, each row's cost_usd is Claude Code's list-price estimate, not a charge.
	billing: "subscription: cost_usd is an estimate" | "API key";
	start: string;
	base_tree: string;
	rows: Row[];
	error?: string;
};

const RUN_ID = /^[A-Za-z0-9_-]+$/;
// Wall-clock limit per claude process.
const TIMEOUT_MS = 30 * 60_000;
// What a caller may add to each process's env: telemetry to a collector, and the egress proxy.
export const EXTRA_ENV = [
	"CLAUDE_CODE_ENABLE_TELEMETRY",
	"CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
	"OTEL_LOGS_EXPORTER",
	"OTEL_METRICS_EXPORTER",
	"OTEL_TRACES_EXPORTER",
	"OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"HTTPS_PROXY",
	"NO_PROXY",
];
export const AUTH = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const write = (file: string, content: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
};

// Agents can write into summaries/ (--add-dir), so a planted symlink, hard link or FIFO is
// unlinked and the file created fresh, never written through; a swapped dir is refused.
const writeSummary = (
	dir: string,
	real: string,
	name: string,
	content: string,
) => {
	if (realpathSync(dir) !== real)
		throw new Error(
			`${dir} no longer resolves to ${real}; refusing to write summaries`,
		);
	const file = join(dir, name);
	rmSync(file, { force: true });
	const fd = openSync(
		file,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o644,
	);
	try {
		writeFileSync(fd, content);
	} finally {
		closeSync(fd);
	}
};

// O_NONBLOCK so a FIFO in its place can't block the open; the isFile check refuses it.
const readRegular = (file: string) => {
	const fd = openSync(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		if (!fstatSync(fd).isFile())
			throw new Error(`${file} is not a regular file`);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
};

/** Runs a setup's processes stage by stage and keeps the run record in <recordRoot>/<runId>/. */
export function runStages(o: {
	setupFile: string;
	repo: string;
	claudeBin: string;
	// The one auth token variable, resolved by the caller.
	auth: Record<string, string>;
	runId: string;
	// Where run records live: absolute and outside the repo.
	recordRoot: string;
	timeoutMs?: number;
	// One worker at the work stage's highest tier, no other stages.
	tierOnly?: boolean;
	// Names from EXTRA_ENV only; the plan's own env wins over them.
	extraEnv?: Record<string, string>;
}): RunSummary {
	for (const k of Object.keys(o.extraEnv ?? {}))
		if (!EXTRA_ENV.includes(k)) throw new Error(`extraEnv may not set ${k}`);
	if (!RUN_ID.test(o.runId))
		throw new Error(`run id ${JSON.stringify(o.runId)} must match ${RUN_ID}`);
	const keys = Object.keys(o.auth);
	if (keys.length !== 1 || !AUTH.includes(keys[0]) || !o.auth[keys[0]])
		throw new Error(`auth must be exactly one of ${AUTH.join(", ")}`);
	const repo = resolve(o.repo);
	mustBeOutside(repo, o.recordRoot, "recordRoot");
	const configRoot = mkdtempSync(join(tmpdir(), "orca-run-"));
	// Holds the private index and each agent's Claude config, transcripts included.
	try {
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				// Agents can edit .git/config, so the runner turns off the helpers it could name.
				[
					"-c",
					"core.fsmonitor=false",
					"-c",
					"core.hooksPath=/dev/null",
					...args,
				],
				{
					cwd: repo,
					encoding: "utf8",
					maxBuffer: 1 << 28,
					stdio: ["ignore", "pipe", "pipe"],
					// Never process.env. The private index shows new files without touching the repo's own.
					env: {
						PATH: process.env.PATH ?? "",
						HOME: process.env.HOME ?? "",
						GIT_INDEX_FILE: join(configRoot, "index"),
					},
				},
			);
		const start = git("rev-parse", "HEAD").trim();
		// The tree as the run finds it, uncommitted work included, so the diff holds only the run's changes.
		git("add", "-A");
		const base_tree = git("write-tree").trim();

		const text = readFileSync(o.setupFile, "utf8");
		const setup = parseSetup(JSON.parse(text));
		const runDir = join(o.recordRoot, o.runId);
		const setupHash = sha256(text);
		// Planned before the run dir exists, so a setup the adapter refuses leaves nothing behind.
		const plan = planRun(setup, {
			repo,
			runDir,
			configRoot,
			setupHash,
			tierOnly: o.tierOnly,
		});
		mkdirSync(o.recordRoot, { recursive: true });
		// Not recursive: an existing run is never overwritten.
		mkdirSync(runDir);
		// Each process reads it through --add-dir, so it exists from the start.
		const summaries = join(runDir, "summaries");
		mkdirSync(summaries);
		const summariesReal = realpathSync(summaries);
		const toSummaries = (name: string, content: string) =>
			writeSummary(summaries, summariesReal, name, content);
		const setupCopy = join(runDir, "setup.json");
		const summary: RunSummary = {
			status: "running",
			billing:
				keys[0] === "CLAUDE_CODE_OAUTH_TOKEN"
					? "subscription: cost_usd is an estimate"
					: "API key",
			start,
			base_tree,
			rows: [],
		};
		const record = () =>
			write(join(runDir, "run.json"), `${JSON.stringify(summary, null, 2)}\n`);
		try {
			write(setupCopy, text);
			write(join(runDir, "setup.sha256"), `${setupHash}\n`);
			const checkSetup = (when: string) => {
				if (sha256(readRegular(setupCopy)) !== setupHash)
					throw new Error(`${setupCopy} changed during the run; ${when}`);
			};
			const bad = new Set<string>();
			let stage: string | undefined;
			for (const p of plan) {
				if (p.stage !== stage) {
					if (bad.size) break;
					stage = p.stage;
					checkSetup(`stopped before the ${stage} stage`);
				}
				const row: Row = {
					stage: p.stage,
					agent: p.agent,
					status: "skipped",
					exit: null,
					cost_usd: null,
					num_turns: null,
					error: null,
				};
				summary.rows.push(row);
				if (p.after.some((id) => bad.has(id))) {
					bad.add(p.agent);
					record();
					continue;
				}
				for (const [file, content] of Object.entries(p.files))
					write(file, content);
				const r = spawnSync(o.claudeBin, p.argv, {
					cwd: p.cwd,
					input: p.stdin,
					encoding: "utf8",
					maxBuffer: 1 << 28,
					timeout: o.timeoutMs ?? TIMEOUT_MS,
					killSignal: "SIGKILL",
					// Never process.env: the plan's env, the two variables a process needs, and the token.
					env: {
						...o.extraEnv,
						...p.env,
						PATH: process.env.PATH ?? "",
						HOME: process.env.HOME ?? "",
						...o.auth,
					},
				});
				const out = r.stdout ?? "";
				const err = r.stderr ?? "";
				write(join(runDir, "stages", `${p.agent}.json`), out);
				if (err) write(join(runDir, "stages", `${p.agent}.err`), err);
				const json = parseResult(out);
				const num = (v: unknown) => (typeof v === "number" ? v : null);
				row.exit = r.status;
				row.cost_usd = num(json?.total_cost_usd);
				row.num_turns = num(json?.num_turns);
				// A max-turns stop exits 0 with subtype error_max_turns, so the exit code alone is not enough.
				const success =
					json?.type === "result" &&
					json.subtype === "success" &&
					json.is_error !== true;
				row.status = r.status === 0 && success ? "ok" : "failed";
				if (row.status === "failed") {
					bad.add(p.agent);
					row.error =
						[
							r.error?.message,
							r.signal && `killed by ${r.signal}`,
							json?.subtype !== "success" && json?.subtype,
							json?.is_error === true && json.result,
							r.status && `exit ${r.status}`,
						]
							.filter(Boolean)
							.join("; ") || "no successful -p result";
				}
				if (typeof json?.result === "string")
					toSummaries(`${p.agent}.md`, `${json.result}\n`);
				git("add", "-A");
				toSummaries(
					"diff.patch",
					git(
						"diff",
						"--cached",
						"--text",
						"--no-ext-diff",
						"--no-textconv",
						base_tree,
					),
				);
				record();
			}
			checkSetup(`found after the ${stage} stage`);
			summary.status = bad.size ? "failed" : "ok";
			record();
			return summary;
		} catch (e) {
			summary.status = "failed";
			summary.error = e instanceof Error ? e.message : String(e);
			// The error that ended the run matters more than a record that can't be written.
			try {
				record();
			} catch {}
			throw e;
		}
	} finally {
		rmSync(configRoot, { recursive: true, force: true });
	}
}
