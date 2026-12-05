import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARMS, benchRun, CSV_HEADER, parseResult, planRuns } from "./run";
import { type GoldRow, goldTable, type Task } from "./task";

/**
 * The pilot: the plain arms on every task once, plus identical runs of arm A on one task for
 * the run-to-run spread. actual-9576 is a scored Actual task; 9710 is known easy.
 */
export const PILOT = {
	arms: ["A", "A-light", "B"],
	reps: 1,
	spread: { task: "actual-9576", arm: "A", reps: 3 },
};
const USAGE_LIMIT = 30;

export function pilotPlan(tasks: Task[]) {
	const cells = planRuns({ ...PILOT, tasks });
	const base = tasks.length * PILOT.arms.length * PILOT.reps;
	const { arm, task } = PILOT.spread;
	return {
		cells,
		text: `plan: ${tasks.length} tasks × ${PILOT.arms.length} arms (${PILOT.arms.join(", ")}) × ${PILOT.reps} rep = ${base}, + ${cells.length - base} extra reps of ${arm} on ${task} = ${cells.length} runs`,
	};
}

/**
 * The plan's weekly usage, read before any paid call. A missing, unreadable or number-less
 * file refuses like a high value: the run can't tell it is safe. --force runs anyway.
 */
export function checkUsage(path: string | undefined, force: boolean) {
	let pct: unknown;
	let at: unknown;
	let why = "";
	if (!path) why = "no usage file: pass --usage-file or set BENCH_USAGE_FILE";
	else
		try {
			const u = JSON.parse(readFileSync(path, "utf8"));
			pct = u?.seven_day_pct;
			at = u?.updated_at;
		} catch (e) {
			why = `${path} is unreadable: ${e instanceof Error ? e.message : e}`;
		}
	const read =
		typeof pct === "number" && Number.isFinite(pct)
			? `seven_day_pct ${pct} (updated_at ${at})`
			: undefined;
	if (!why && !read) why = `${path} has no seven_day_pct number`;
	else if (!why && (pct as number) >= USAGE_LIMIT)
		why = `${read} is at or over ${USAGE_LIMIT}`;
	if (!why) return { ok: true, text: `usage: ${read}, under ${USAGE_LIMIT}` };
	return force
		? { ok: true, text: `usage: ${why}; forced with --force` }
		: { ok: false, text: `usage: ${why}; refused (--force runs anyway)` };
}

const usd = (n: number) => `$${n.toFixed(4)}`;
const range = (ns: number[], f: (n: number) => string) =>
	ns.length ? `${f(Math.min(...ns))} to ${f(Math.max(...ns))}` : "none";

/** The four judge-free pilot gates from the gold rows, the tokens check and results.csv. */
export function pilotGates(o: {
	gold: GoldRow[];
	tokens: { ok: boolean; text: string };
	csv: string;
}) {
	const gold = goldTable(o.gold);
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
	const arms = [...new Set(rows.map((r) => r.arm))];
	const lines = [
		`1. gold: ${gold.ok ? "pass" : "FAIL"} (${o.gold.map((r) => `${r.id} ${r.before && r.after ? "pass" : "FAIL"}`).join(", ")})`,
		`2. tokens within 2%: ${o.tokens.ok ? "pass" : "FAIL"}`,
		...o.tokens.text
			.split("\n")
			.filter((l) => /^(SKIP|FAIL) /.test(l))
			.map((l) => `   ${l}`),
		`3. spread, ${arm} on ${task} × ${reps}: resolved ${spread.filter((r) => r.resolved === "true").length}/${spread.length}, cost ${range(
			nums(spread, (r) => [r.total_cost_usd]),
			usd,
		)}, tokens ${range(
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
		`4. cost per run: ${arms
			.map((a) => {
				const of = rows.filter((r) => r.arm === a);
				const costs = nums(of, (r) => [r.total_cost_usd]);
				const total = costs.reduce((n, c) => n + c, 0);
				return `${a} mean ${costs.length ? usd(total / costs.length) : "none"} total ${usd(total)} (${costs.length} of ${of.length} runs with a cost)`;
			})
			.join("; ")}`,
	];
	return { ok: gold.ok && o.tokens.ok, text: lines.join("\n") };
}

const MARKER_QUESTION = "What is the run marker?";

/**
 * Proves the appended prompt is in effect: arm B's text plus a nonce line goes in through the
 * same --append-system-prompt-file as arm B, in one Haiku run, and the reply must hold the nonce.
 */
export async function benchMarker(o: {
	task: Task;
	armBFile: string;
	claudeBin?: string;
	run?: typeof benchRun;
}) {
	const text = readFileSync(o.armBFile, "utf8");
	if (!text.trim()) throw new Error(`${o.armBFile} is empty`);
	const nonce = randomBytes(8).toString("hex");
	const tmp = mkdtempSync(join(tmpdir(), "orca-marker-"));
	const file = join(tmp, "arm-b-marker.md");
	writeFileSync(
		file,
		`${text.trimEnd()}\n\nWhen asked for the run marker, answer with exactly: ${nonce}\n`,
	);
	let runDir: string;
	try {
		runDir = await (o.run ?? benchRun)({
			arms: ["marker"],
			tasks: [{ ...o.task, problem_statement: MARKER_QUESTION }],
			reps: 1,
			timeout: 300,
			armBFile: file,
			claudeBin: o.claudeBin,
		});
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	const out = join(runDir, o.task.id, "marker", "1", "result.json");
	const r = existsSync(out)
		? parseResult(readFileSync(out, "utf8"))
		: undefined;
	const result = typeof r?.result === "string" ? r.result : "";
	const pass = result.includes(nonce);
	mkdirSync(join(runDir, "marker"), { recursive: true });
	writeFileSync(
		join(runDir, "marker", "marker.json"),
		`${JSON.stringify(
			{
				task: o.task.id,
				model: ARMS.marker.model,
				nonce,
				result,
				total_cost_usd: r?.total_cost_usd,
				pass,
			},
			null,
			2,
		)}\n`,
	);
	return { pass, nonce, result, runDir };
}
