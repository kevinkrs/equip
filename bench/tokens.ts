import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	parseResult,
	type Result,
	TOKEN_TYPES,
	type Usage,
	usageOf,
} from "./run";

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
type Record_ = { run_id: string; task: string; arm: string; rep: number };
const attrs = (list: Attribute[] = []) =>
	Object.fromEntries(
		list.map((a) => [
			a.key,
			a.value?.stringValue ?? a.value?.intValue ?? a.value?.doubleValue,
		]),
	);

/**
 * Gate 2: per run, the claude_code.api_request events of its session, summed per token type,
 * against modelUsage in its -p JSON, within 2%. Telemetry is open to agent code on the
 * sandbox network, so anything it could add fails the gate: events of an unknown session,
 * bench attributes that don't match the session's run, or token counts that are not
 * non-negative integers. Extra events for a real session push its sum over modelUsage.
 */
export function checkTokens(
	runs: { record: Record_; result: Result | undefined }[],
	otelLines: string[],
) {
	const problems: string[] = [];
	const bySession = new Map<string, { record: Record_; sum: Usage }>();
	for (const { record, result } of runs) {
		if (!result?.session_id)
			problems.push(`${record.task}/${record.arm}/${record.rep}: no -p JSON`);
		else
			bySession.set(result.session_id, {
				record,
				sum: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
			});
	}
	for (const l of otelLines.filter((l) => l.trim())) {
		for (const rl of JSON.parse(l).resourceLogs ?? []) {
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
					if (!run) {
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
							`${r.task}/${r.arm}/${r.rep}: an event's bench attributes do not match its session`,
						);
					if (NOT_IN_MODEL_USAGE.test(String(a.query_source))) continue;
					for (const type of TOKEN_TYPES) {
						const n = Number(a[TELEMETRY_KEYS[type]] ?? 0);
						if (!Number.isSafeInteger(n) || n < 0)
							problems.push(
								`${r.task}/${r.arm}/${r.rep}: ${TELEMETRY_KEYS[type]} is ${a[TELEMETRY_KEYS[type]]}`,
							);
						else run.sum[type] += n;
					}
				}
		}
	}
	const lines: string[] = [];
	for (const { record: r, sum } of bySession.values()) {
		const result = runs.find((x) => x.record === r)?.result as Result;
		const expected = usageOf(result);
		const cells = TOKEN_TYPES.map((type) => {
			const t = sum[type];
			const m = expected[type];
			const off = Math.abs(t - m) > 0.02 * m;
			if (off) problems.push(`${r.task}/${r.arm}/${r.rep}: ${type} off`);
			const pct = m ? ((100 * (t - m)) / m).toFixed(1) : t ? "inf" : "0.0";
			return `${type} ${t} vs ${m} (${pct}%)${off ? " OFF" : ""}`;
		});
		lines.push(`${r.task} ${r.arm} ${r.rep}: ${cells.join(", ")}`);
	}
	return {
		ok: !problems.length,
		text: [...lines, ...problems.map((p) => `FAIL ${p}`)].join("\n"),
	};
}

/** bench tokens: every run under a run dir, against the collector's files, rotated ones included. */
export function benchTokens(runDir: string) {
	const runs = (readdirSync(runDir, { recursive: true }) as string[])
		.filter((f) => f.endsWith("record.json"))
		.sort()
		.map((f) => {
			const dir = join(runDir, dirname(f));
			return {
				record: JSON.parse(readFileSync(join(dir, "record.json"), "utf8")),
				result: parseResult(readFileSync(join(dir, "result.json"), "utf8")),
			};
		});
	if (!runs.length) throw new Error(`${runDir} has no runs`);
	const otel = join(runDir, "otel");
	const lines = readdirSync(otel)
		.filter((f) => /^otel.*\.jsonl$/.test(f))
		.flatMap((f) => readFileSync(join(otel, f), "utf8").split("\n"));
	return checkTokens(runs, lines);
}
