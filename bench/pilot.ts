import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseResult, type Result } from "#/executor/claude-code";
import { agentImage } from "./image";
import {
	CSV_HEADER,
	planRuns,
	prepare,
	RUNS_DIR,
	redactRunFiles,
	runOne,
} from "./run";
import { withSandbox } from "./sandbox";
import type { Task } from "./task";

/**
 * The pilot: the plain arms on every task once, plus identical runs of arm A on one task for
 * the run-to-run spread. actual-9576 is a scored Actual task; 9710 is known easy.
 */
export const PILOT = {
	arms: ["A", "A-light", "B"],
	reps: 1,
	spread: { task: "actual-9576", arm: "A", reps: 3 },
};
// The SWE-rebench agent images are no lighter (tox's is 5.25 GB to this one's 5.02 GB) and run under emulation.
export const MARKER_TASK = "actual-9576";
const USAGE_LIMIT = 30;
const USAGE_MAX_AGE_HOURS = 6;

export function pilotPlan(tasks: Task[]) {
	const runs = planRuns({ ...PILOT, tasks }).length;
	const base = tasks.length * PILOT.arms.length * PILOT.reps;
	const { arm, task } = PILOT.spread;
	return `plan: ${tasks.length} tasks × ${PILOT.arms.length} arms (${PILOT.arms.join(", ")}) × ${PILOT.reps} rep = ${base}, + ${runs - base} extra reps of ${arm} on ${task} = ${runs} runs`;
}

const UsageSchema = z.object({
	seven_day_pct: z.number().min(0),
	updated_at: z.string(),
});
const readJson = (path: string): unknown => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		return e instanceof Error ? e : new Error(String(e));
	}
};

/**
 * The plan's weekly usage, read before any paid call. Whatever can't show the plan is under
 * the limit refuses: no file, an unreadable one, no or a negative number, or an updated_at
 * that is no date, in the future or 6 h old or more. --force runs anyway.
 */
export function checkUsage(
	path: string | undefined,
	force: boolean,
	now = Date.now(),
) {
	const refuse = (why: string) =>
		force
			? { ok: true, text: `usage: ${why}; forced with --force` }
			: { ok: false, text: `usage: ${why}; refused (--force runs anyway)` };
	if (!path)
		return refuse("no usage file: pass --usage-file or set BENCH_USAGE_FILE");
	const json = readJson(path);
	if (json instanceof Error)
		return refuse(`${path} is unreadable: ${json.message}`);
	const usage = UsageSchema.safeParse(json);
	if (!usage.success)
		return refuse(
			`${path} needs seven_day_pct >= 0 and updated_at: ${usage.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
		);
	const { seven_day_pct: pct, updated_at } = usage.data;
	const hours = (now - Date.parse(updated_at)) / 3_600_000;
	if (Number.isNaN(hours)) return refuse(`updated_at ${updated_at} is no date`);
	// Past 5 minutes of clock skew, a future time (say local time written as UTC) would read as fresh.
	if (hours < -5 / 60)
		return refuse(`updated_at ${updated_at} is in the future`);
	const read = `seven_day_pct ${pct}, updated ${hours.toFixed(1)} h ago`;
	if (hours >= USAGE_MAX_AGE_HOURS)
		return refuse(`${read}, ${USAGE_MAX_AGE_HOURS} h or more`);
	if (pct >= USAGE_LIMIT) return refuse(`${read}, at or over ${USAGE_LIMIT}`);
	return { ok: true, text: `usage: ${read}, under ${USAGE_LIMIT}` };
}

const usd = (n: number) => `$${n.toFixed(4)}`;
const range = (ns: number[], f: (n: number) => string) =>
	ns.length ? `${f(Math.min(...ns))} to ${f(Math.max(...ns))}` : "none";

/**
 * The four judge-free pilot gates, from the tokens check and results.csv. Gold has passed by
 * the time this runs. The spread fails with fewer runs with a cost than planned.
 */
export function pilotGates(o: {
	tasks: number;
	tokens: { ok: boolean; text: string };
	csv: string;
}) {
	const header = CSV_HEADER.split(",");
	const rows = o.csv
		.trim()
		.split("\n")
		.slice(1)
		.map((l) => Object.fromEntries(l.split(",").map((v, i) => [header[i], v])));
	// An error row has empty cells: they are no value, not 0.
	const nums = (rs: typeof rows, f: (r: Record<string, string>) => string[]) =>
		rs
			.filter((r) => f(r).every((v) => v !== ""))
			.map((r) => f(r).reduce((n, v) => n + Number(v), 0));
	const { task, arm, reps } = PILOT.spread;
	const spread = rows.filter((r) => r.task === task && r.arm === arm);
	const spreadCosts = nums(spread, (r) => [r.total_cost_usd]);
	const spreadOk = spreadCosts.length >= reps;
	// One run per task × arm; the spread's extra reps stay in gate 3.
	const first = rows.filter((r) => r.rep === "1");
	const arms = [...new Set(first.map((r) => r.arm))];
	const lines = [
		`1. gold: pass (${o.tasks} tasks)`,
		`2. tokens within 2%: ${o.tokens.ok ? "pass" : "FAIL"}`,
		...o.tokens.text
			.split("\n")
			.filter((l) => /^(SKIP|FAIL) /.test(l))
			.map((l) => `   ${l}`),
		`3. spread, ${arm} on ${task}: ${spreadOk ? "pass" : "FAIL"} (${spreadCosts.length} of ${reps} runs with a cost), resolved ${spread.filter((r) => r.resolved === "true").length}/${spread.length}, cost ${range(spreadCosts, usd)}, tokens ${range(
			nums(spread, (r) => [
				r.input_tokens,
				r.output_tokens,
				r.cache_read_tokens,
				r.cache_write_tokens,
			]),
			String,
		)}, wall ${range(
			nums(spread, (r) => [r.wall_seconds]),
			(n) => `${n.toFixed(1)} s`,
		)}`,
		`4. cost per run (rep 1): ${arms
			.map((a) => {
				const of = first.filter((r) => r.arm === a);
				const costs = nums(of, (r) => [r.total_cost_usd]);
				const total = costs.reduce((n, c) => n + c, 0);
				return `${a} mean ${costs.length ? usd(total / costs.length) : "none"} total ${usd(total)} (${costs.length} of ${of.length} runs with a cost)`;
			})
			.join("; ")}`,
	];
	return { ok: o.tokens.ok && spreadOk, text: lines.join("\n") };
}

const MARKER_QUESTION = "What is the run marker?";

/** With no tools and one turn, the nonce can only come from the appended system prompt. */
export const markerPass = (nonce: string, r: Result | undefined) =>
	typeof r?.result === "string" &&
	r.result.includes(nonce) &&
	r.num_turns === 1;

/**
 * Proves the appended prompt is in effect: arm B's text plus a nonce line goes in through the
 * same --append-system-prompt-file as arm B, in one Haiku run in the sandbox, with no tools,
 * and the reply must hold the nonce.
 */
export async function benchMarker(o: {
	task: Task;
	armBFile: string;
	claudeBin?: string;
}) {
	const text = readFileSync(o.armBFile, "utf8");
	if (!text.trim()) throw new Error(`${o.armBFile} is empty`);
	const nonce = randomBytes(8).toString("hex");
	const { credential, notice } = prepare({
		arms: [],
		tasks: [],
		reps: 1,
		timeout: 1,
		claudeBin: o.claudeBin,
	});
	console.error(notice);
	const runId = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(RUNS_DIR, runId);
	const img = agentImage(o.task);
	mkdirSync(join(runDir, "marker"), { recursive: true });
	const redactOnExit = () => redactRunFiles(runDir, Object.values(credential));
	process.once("exit", redactOnExit);
	const stdout = await withSandbox(runDir, () =>
		runOne(
			{ ...o.task, problem_statement: MARKER_QUESTION },
			"marker",
			1,
			img,
			{
				runId,
				runDir,
				timeout: 300,
				armFile: null,
				claudeBin: o.claudeBin ?? null,
				credential,
				marker: `${text.trimEnd()}\n\nWhen asked for the run marker, answer with exactly: ${nonce}`,
			},
		),
	);
	process.off("exit", redactOnExit);
	redactOnExit();
	const r = parseResult(stdout);
	const pass = markerPass(nonce, r);
	writeFileSync(
		join(runDir, "marker", "marker.json"),
		`${JSON.stringify({ nonce, pass, num_turns: r?.num_turns }, null, 2)}\n`,
	);
	return { pass, nonce, result: r?.result, num_turns: r?.num_turns, runDir };
}
