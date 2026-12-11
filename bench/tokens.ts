import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseResult, type Result } from "#/executor/claude-code";
import { ARMS, applyCollector, TOKEN_TYPES, type Usage, usageOf } from "./run";

// modelUsage leaves out the permission classifier (auto mode, never on under dontAsk).
// The auto_mode* query_source names are read from the 2.1.337 binary; the docs do not list them.
const NOT_IN_MODEL_USAGE = /^auto_mode/;
const TELEMETRY_KEYS: Record<keyof Usage, string> = {
	input: "input_tokens",
	output: "output_tokens",
	cache_read: "cache_read_tokens",
	cache_write: "cache_creation_tokens",
};
const BENCH_KEYS = ["run_id", "arm", "task", "rep"] as const;

type Attribute = {
	key: string;
	value?: {
		stringValue?: string;
		intValue?: string | number;
		doubleValue?: number;
	};
};
type Record_ = {
	run_id: string;
	task: string;
	arm: string;
	rep: number;
	exit_code?: number | null;
	wall_seconds?: number;
	timeout_seconds?: number;
};
// timeout's own exit, and its SIGKILL after -k: claude never printed its -p JSON. The wall
// time tells them from an OOM kill (also 137) or agent code exiting 124 early.
export const timedOut = (r: Record_) =>
	[124, 137].includes(r.exit_code ?? -1) &&
	(r.wall_seconds ?? 0) >= (r.timeout_seconds ?? Number.POSITIVE_INFINITY);
const attrs = (list: Attribute[] = []) =>
	Object.fromEntries(
		list.map((a) => [
			a.key,
			a.value?.stringValue ?? a.value?.intValue ?? a.value?.doubleValue,
		]),
	);
const zero = (): Usage => ({
	input: 0,
	output: 0,
	cache_read: 0,
	cache_write: 0,
});
const total = (u: Usage) => TOKEN_TYPES.reduce((n, t) => n + u[t], 0);

/**
 * Gate 2: per run, the claude_code.api_request events of its session, summed per token type,
 * against modelUsage in its -p JSON, within 2%. Telemetry is open to agent code on the
 * sandbox network, so anything it could add fails the gate: events of an unknown session,
 * bench attributes that don't match the session's run, or token counts that are not
 * non-negative integers. Extra events for a real session push its sum over modelUsage.
 * A run with no usage or no counted event fails too: it proves nothing. A run that timed out
 * has no modelUsage to check, so it and the events tagged with it are skipped. With no run
 * left to check, the gate fails.
 */
export function checkTokens(
	runs: { record: Record_; result: Result | undefined }[],
	otelFiles: Record<string, string>,
) {
	const problems: string[] = [];
	const skipped: string[] = [];
	// Arms D run many claude processes and a triage, with no single -p JSON to hold them against.
	const equip: string[] = [];
	const name = (r: Record_) => `${r.task}/${r.arm}/${r.rep}`;
	const bySession = new Map<
		string,
		{ record: Record_; expected: Usage; sum: Usage; events: number }
	>();
	for (const { record, result } of runs) {
		const session = result?.session_id;
		const seen = session && bySession.get(session);
		if (ARMS[record.arm]?.cli) equip.push(name(record));
		else if (!session && timedOut(record)) skipped.push(name(record));
		else if (!session) problems.push(`${name(record)}: no -p JSON`);
		else if (seen)
			problems.push(
				`${name(record)}: session ${session} is also ${name(seen.record)}`,
			);
		else
			bySession.set(session, {
				record,
				expected: usageOf(result),
				sum: zero(),
				events: 0,
			});
	}
	for (const [file, text] of Object.entries(otelFiles))
		text.split("\n").forEach((l, i) => {
			if (!l.trim()) return;
			let batch: {
				resourceLogs?: {
					resource?: { attributes?: Attribute[] };
					scopeLogs?: {
						logRecords?: {
							body?: { stringValue?: string };
							attributes?: Attribute[];
						}[];
					}[];
				}[];
			};
			try {
				batch = JSON.parse(l);
			} catch {
				problems.push(`${file}:${i + 1} malformed`);
				return;
			}
			for (const rl of batch.resourceLogs ?? []) {
				const resource = attrs(rl.resource?.attributes);
				for (const sl of rl.scopeLogs ?? [])
					for (const lr of sl.logRecords ?? []) {
						const a = attrs(lr.attributes);
						if (
							a["event.name"] !== "api_request" &&
							lr.body?.stringValue !== "claude_code.api_request"
						)
							continue;
						const session = String(a["session.id"]);
						const run = bySession.get(session);
						if (!run && resource["equip.run_id"] && !resource["bench.run_id"])
							continue;
						if (!run) {
							const tagged = `${resource["bench.task"]}/${resource["bench.arm"]}/${resource["bench.rep"]}`;
							if (skipped.includes(tagged)) continue;
							problems.push(`api_request of unknown session ${session}`);
							continue;
						}
						const r = run.record;
						if (
							BENCH_KEYS.some(
								(k) => String(resource[`bench.${k}`]) !== String(r[k]),
							)
						)
							problems.push(
								`${name(r)}: an event's bench attributes do not match its session`,
							);
						if (NOT_IN_MODEL_USAGE.test(String(a.query_source))) continue;
						run.events++;
						for (const type of TOKEN_TYPES) {
							const n = Number(a[TELEMETRY_KEYS[type]] ?? 0);
							if (!Number.isSafeInteger(n) || n < 0)
								problems.push(
									`${name(r)}: ${TELEMETRY_KEYS[type]} is ${a[TELEMETRY_KEYS[type]]}`,
								);
							else run.sum[type] += n;
						}
					}
			}
		});
	if (!bySession.size && !equip.length) problems.push("no run was checked");
	const lines: string[] = [];
	for (const { record: r, expected, sum, events } of bySession.values()) {
		if (!total(expected)) problems.push(`${name(r)}: no usage in modelUsage`);
		if (!events) problems.push(`${name(r)}: no api_request event`);
		const cells = TOKEN_TYPES.map((type) => {
			const t = sum[type];
			const m = expected[type];
			const off = Math.abs(t - m) > 0.02 * m;
			if (off) problems.push(`${name(r)}: ${type} off`);
			const pct = m ? ((100 * (t - m)) / m).toFixed(1) : t ? "inf" : "0.0";
			return `${type} ${t} vs ${m} (${pct}%)${off ? " OFF" : ""}`;
		});
		lines.push(`${r.task} ${r.arm} ${r.rep}: ${cells.join(", ")}`);
	}
	return {
		ok: !problems.length,
		text: [
			...lines,
			...skipped.map((s) => `SKIP ${s}: timed out, no modelUsage`),
			...equip.map(
				(s) =>
					`SKIP ${s}: arm D is priced from the collector and cross-checked against its run record`,
			),
			...problems.map((p) => `FAIL ${p}`),
		].join("\n"),
	};
}

/** bench tokens: every run under a run dir, against the collector's files, rotated ones included. */
export function benchTokens(runDir: string) {
	// Re-prices the run first, so an interrupted one gets its collector columns too.
	if (existsSync(join(runDir, "results.csv"))) applyCollector(runDir);
	const runs = (readdirSync(runDir, { recursive: true }) as string[])
		.filter((f) => f.endsWith("record.json"))
		.sort()
		.map((f) => {
			const result = join(runDir, dirname(f), "result.json");
			return {
				record: JSON.parse(readFileSync(join(runDir, f), "utf8")),
				// A run that ended in an error has a record and no result.
				result: existsSync(result)
					? parseResult(readFileSync(result, "utf8"))
					: undefined,
			};
		});
	if (!runs.length) throw new Error(`${runDir} has no runs`);
	const otel = join(runDir, "otel");
	const files = existsSync(otel)
		? readdirSync(otel).filter((f) => /^otel.*\.jsonl$/.test(f))
		: [];
	const r = checkTokens(
		runs,
		Object.fromEntries(
			files.map((f) => [f, readFileSync(join(otel, f), "utf8")]),
		),
	);
	// The collector's cost against each run's own record (applyCollector), for every arm.
	const off = runs.flatMap(({ record }) =>
		record.collector?.cross_check?.status === "off"
			? [
					`FAIL ${record.task}/${record.arm}/${record.rep}: cross-check off: ${record.collector.cross_check.details.join("; ")}`,
				]
			: [],
	);
	return {
		ok: r.ok && !off.length,
		text: [r.text, ...off].join("\n"),
	};
}
