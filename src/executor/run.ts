import { execFileSync, spawn } from "node:child_process";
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
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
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

// Agent output can carry escape sequences (a prompt-injected command, say); none reach the terminal.
export const isControl = (c: string) => {
	const n = c.charCodeAt(0);
	return n < 0x20 || (n >= 0x7f && n < 0xa0);
};
const printable = (s: string) =>
	[...s].map((c) => (isControl(c) ? " " : c)).join("");

// What a tool call is about, never its content: the file, a command's first line up to any heredoc, the pattern.
const toolLine = (
	agent: string,
	name: unknown,
	input: unknown,
	// The cwd as given and its real path: an agent may name a file through either (macOS /tmp is a symlink).
	cwds: string[],
) => {
	const i = (input ?? {}) as Record<string, unknown>;
	const about = [
		i.file_path,
		i.notebook_path,
		i.command,
		i.pattern,
		i.path,
		i.url,
	]
		.find((v): v is string => typeof v === "string")
		?.split("\n")[0]
		.split("<<")[0]
		.replace(/\s+/g, " ")
		.trim();
	const shown =
		about && isAbsolute(about)
			? cwds
					.map((c) => relative(c, about) || ".")
					.sort((a, b) => a.length - b.length)[0]
			: about;
	const line = `${agent}  ${String(name)}${shown ? ` ${shown}` : ""}`;
	return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};

const took = (ms: number) => {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

type Exit = {
	status: number | null;
	signal: string | null;
	error?: Error;
	// The result event's line, the only part of stdout the record keeps.
	result?: string;
	stderr: string;
};

// One claude -p, its stream-json read line by line: tool calls go to onTool, only the result event is kept.
const runProcess = (
	bin: string,
	p: { argv: string[]; cwd: string; stdin: string },
	env: Record<string, string>,
	timeoutMs: number,
	onTool: (name: unknown, input: unknown) => void,
) =>
	new Promise<Exit>((done) => {
		const exit: Exit = { status: null, signal: null, stderr: "" };
		const child = spawn(bin, p.argv, {
			cwd: p.cwd,
			env,
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			done(exit);
		};
		child.on("error", (e) => {
			exit.error = e;
			finish();
		});
		child.on("close", (status, signal) => {
			exit.status = status;
			exit.signal = signal;
			finish();
		});
		// A wrapper that doesn't exec leaves its child holding the pipes after the kill, so close never comes.
		child.on("exit", (status, signal) => {
			if (!signal) return;
			exit.status = status;
			exit.signal = signal;
			child.stdout.destroy();
			child.stderr.destroy();
			finish();
		});
		// A process that exits without reading its stdin must not crash the runner.
		child.stdin.on("error", () => {});
		child.stdin.end(p.stdin);
		child.stderr.setEncoding("utf8").on("data", (d) => {
			exit.stderr += d;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			const e = parseResult(line) as
				| { type?: unknown; message?: { content?: unknown } }
				| undefined;
			if (e?.type === "result") exit.result = line;
			else if (e?.type === "assistant" && Array.isArray(e.message?.content))
				for (const b of e.message.content)
					if (b?.type === "tool_use") onTool(b.name, b.input);
		});
	});

/** Runs a setup's processes stage by stage and keeps the run record in <recordRoot>/<runId>/. */
export async function runStages(o: {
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
	// One line per agent start and end and per tool call, for a person watching; never recorded.
	progress?: (line: string) => void;
}): Promise<RunSummary> {
	// One line each, at most 200 characters: a failed line quotes the agent's own error text.
	const say = (line: string) => {
		const shown = printable(line);
		o.progress?.(shown.length > 200 ? `${shown.slice(0, 199)}…` : shown);
	};
	for (const k of Object.keys(o.extraEnv ?? {}))
		if (!EXTRA_ENV.includes(k)) throw new Error(`extraEnv may not set ${k}`);
	if (!RUN_ID.test(o.runId))
		throw new Error(`run id ${JSON.stringify(o.runId)} must match ${RUN_ID}`);
	const keys = Object.keys(o.auth);
	if (keys.length !== 1 || !AUTH.includes(keys[0]) || !o.auth[keys[0]])
		throw new Error(`auth must be exactly one of ${AUTH.join(", ")}`);
	const repo = resolve(o.repo);
	mustBeOutside(repo, o.recordRoot, "recordRoot");
	const configRoot = mkdtempSync(join(tmpdir(), "equip-run-"));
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
		// equip run starts the design agent like any reviewer and doesn't stop for the user's OK.
		if (!o.tierOnly && setup.setup.steps.some((s) => s.stage === "design"))
			say("This setup has a design stop; /equip runs it with your OK.");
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
					say(`${p.agent} skipped: an agent it depends on failed`);
					record();
					continue;
				}
				for (const [file, content] of Object.entries(p.files))
					write(file, content);
				say(`${p.agent} (${p.argv[p.argv.indexOf("--model") + 1]}) started…`);
				const began = Date.now();
				const cwds = [p.cwd, realpathSync(p.cwd)];
				const r = await runProcess(
					o.claudeBin,
					p,
					// Never process.env: the plan's env, the two variables a process needs, and the token.
					{
						...o.extraEnv,
						...p.env,
						PATH: process.env.PATH ?? "",
						HOME: process.env.HOME ?? "",
						...o.auth,
					},
					o.timeoutMs ?? TIMEOUT_MS,
					(name, input) => say(toolLine(p.agent, name, input, cwds)),
				);
				// Only the result event: tool inputs and outputs carry file contents and command output.
				write(
					join(runDir, "stages", `${p.agent}.json`),
					r.result ? `${r.result}\n` : "",
				);
				if (r.stderr) write(join(runDir, "stages", `${p.agent}.err`), r.stderr);
				const json = parseResult(r.result ?? "");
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
				const cost =
					row.cost_usd === null
						? ""
						: `, $${row.cost_usd.toFixed(2)}${summary.billing === "API key" ? "" : " (estimate on subscription)"}`;
				const time = took(Date.now() - began);
				say(
					row.status === "ok"
						? `${p.agent} done: ${time}${cost}`
						: `${p.agent} failed: ${time}${cost}: ${row.error}`,
				);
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
