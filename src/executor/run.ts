import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseSetup } from "#/lib/setup";
import { planRun } from "./claude-code";

export type Row = {
	stage: string;
	agent: string;
	status: "ok" | "failed" | "skipped";
	exit: number | null;
	cost_usd: number | null;
	num_turns: number | null;
	// Why a process failed: the spawn error, the signal, the end of stderr.
	error: string | null;
};
export type RunSummary = {
	status: "running" | "ok" | "failed";
	start: string;
	base_tree: string;
	rows: Row[];
	error?: string;
};

const RUN_ID = /^[A-Za-z0-9_-]+$/;
// Wall-clock limit per claude process.
const TIMEOUT_MS = 30 * 60_000;
const AUTH = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// Agents run with Bash in the repo, so they can plant symlinks in the run record: a path that
// resolves outside root, or is itself a symlink, is refused instead of written through.
const writeInside = (root: string, file: string, content: string) => {
	mkdirSync(dirname(file), { recursive: true });
	const dir = realpathSync(dirname(file));
	if (dir !== root && !dir.startsWith(`${root}${sep}`))
		throw new Error(
			`${file} resolves outside the run record ${root}; refusing to write it`,
		);
	let fd: number;
	try {
		fd = openSync(
			file,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_TRUNC |
				constants.O_NOFOLLOW,
			0o644,
		);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ELOOP")
			throw new Error(
				`${file} is a symlink; refusing to write the run record through it`,
			);
		throw e;
	}
	try {
		writeFileSync(fd, content);
	} finally {
		closeSync(fd);
	}
};

/** Runs a setup's processes stage by stage and keeps the run record in .orca/runs/<runId>/. */
export function runStages(o: {
	setupFile: string;
	repo: string;
	claudeBin: string;
	// The one auth token variable, resolved by the caller.
	auth: Record<string, string>;
	runId: string;
	timeoutMs?: number;
}): RunSummary {
	if (!RUN_ID.test(o.runId))
		throw new Error(`run id ${JSON.stringify(o.runId)} must match ${RUN_ID}`);
	const keys = Object.keys(o.auth);
	if (keys.length !== 1 || !AUTH.includes(keys[0]) || !o.auth[keys[0]])
		throw new Error(`auth must be exactly one of ${AUTH.join(", ")}`);
	const repo = resolve(o.repo);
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
		const paths = ["--", ".", ":(exclude).orca/runs"];
		// The tree as the run finds it, uncommitted work included, so the diff holds only the run's changes.
		git("add", "-A", ...paths);
		const base_tree = git("write-tree").trim();

		const text = readFileSync(o.setupFile, "utf8");
		const setup = parseSetup(JSON.parse(text));
		const runDir = join(repo, ".orca", "runs", o.runId);
		const setupHash = sha256(text);
		// Planned before the run dir exists, so a setup the adapter refuses leaves nothing behind.
		const plan = planRun(setup, {
			repo,
			runDir,
			configRoot,
			setupHash,
		});
		mkdirSync(dirname(runDir), { recursive: true });
		// "wx" never follows or replaces an existing path, a planted symlink included.
		try {
			writeFileSync(join(dirname(runDir), ".gitignore"), "*\n", { flag: "wx" });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
		// Not recursive: an existing run is never overwritten.
		mkdirSync(runDir);
		const root = realpathSync(runDir);
		const write = (file: string, content: string) =>
			writeInside(root, file, content);
		const setupCopy = join(runDir, "setup.json");
		const summary: RunSummary = {
			status: "running",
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
				if (sha256(readFileSync(setupCopy, "utf8")) !== setupHash)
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
						...p.env,
						PATH: process.env.PATH ?? "",
						HOME: process.env.HOME ?? "",
						...o.auth,
					},
				});
				const out = r.stdout ?? "";
				const err = r.stderr ?? "";
				write(join(runDir, "stages", `${p.agent}.json`), out);
				write(join(runDir, "stages", `${p.agent}.err`), err);
				let json: Record<string, unknown> | null = null;
				try {
					const parsed = JSON.parse(out);
					if (parsed && typeof parsed === "object") json = parsed;
				} catch {}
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
							err.slice(-2000).trim(),
						]
							.filter(Boolean)
							.join("\n") ||
						(r.status ? `exit ${r.status}` : "no successful -p result");
				}
				if (typeof json?.result === "string")
					write(join(runDir, "summaries", `${p.agent}.md`), `${json.result}\n`);
				git("add", "-A", ...paths);
				write(
					join(runDir, "summaries", "diff.patch"),
					git(
						"diff",
						"--cached",
						"--no-ext-diff",
						"--no-textconv",
						base_tree,
						...paths,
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
			record();
			throw e;
		}
	} finally {
		rmSync(configRoot, { recursive: true, force: true });
	}
}
