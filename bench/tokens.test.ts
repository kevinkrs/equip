import assert from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchTokens, checkTokens } from "./tokens";

const record = { run_id: "r1", task: "t1", arm: "A", rep: 1 };
const result = {
	session_id: "s1",
	modelUsage: {
		"claude-sonnet-5-5": {
			inputTokens: 1000,
			outputTokens: 200,
			cacheReadInputTokens: 5000,
			cacheCreationInputTokens: 800,
		},
	},
};
const str = (stringValue: string) => ({ stringValue });
// One OTLP logs export as the collector's file exporter writes it: one JSON line.
const line = (
	events: {
		session?: string;
		source?: string;
		tokens: [number, number, number, number] | string[];
	}[],
	resource: Record<string, string> = {
		"bench.run_id": "r1",
		"bench.arm": "A",
		"bench.task": "t1",
		"bench.rep": "1",
	},
) =>
	JSON.stringify({
		resourceLogs: [
			{
				resource: {
					attributes: Object.entries(resource).map(([key, v]) => ({
						key,
						value: str(v),
					})),
				},
				scopeLogs: [
					{
						logRecords: events.map((e) => ({
							body: str("claude_code.api_request"),
							attributes: [
								{ key: "event.name", value: str("api_request") },
								{ key: "session.id", value: str(e.session ?? "s1") },
								{ key: "query_source", value: str(e.source ?? "sdk") },
								...[
									"input_tokens",
									"output_tokens",
									"cache_read_tokens",
									"cache_creation_tokens",
								].map((key, i) => ({
									key,
									value: { intValue: String(e.tokens[i]) },
								})),
							],
						})),
					},
				],
			},
		],
	});
const otel = (...lines: string[]) => ({ "otel.jsonl": lines.join("\n") });
const matching = line([
	{ tokens: [600, 150, 3000, 800] },
	{ tokens: [400, 50, 2000, 0] },
]);

test("telemetry that sums to modelUsage passes, and a permission-classifier request is left out", () => {
	const r = checkTokens(
		[{ record, result }],
		otel(matching, line([{ source: "auto_mode", tokens: [99, 99, 99, 99] }])),
	);
	assert.equal(r.ok, true, r.text);
});

test("a mismatch over 2% in a token type fails, and 1% passes", () => {
	const off = (input: number) =>
		checkTokens(
			[{ record, result }],
			otel(
				line([
					{ tokens: [600, 150, 3000, 800] },
					{ tokens: [input, 50, 2000, 0] },
				]),
			),
		);
	assert.equal(off(450).ok, false);
	assert.match(off(450).text, /input 1050 vs 1000 \(5\.0%\) OFF/);
	assert.equal(off(421).ok, false);
	assert.equal(off(410).ok, true);
});

test("fake events from agent code fail the gate: an extra event, another session, or forged attributes", () => {
	const extra = line([{ tokens: [100, 0, 0, 0] }]);
	assert.equal(
		checkTokens([{ record, result }], otel(matching, extra)).ok,
		false,
	);
	const stranger = line([{ session: "s9", tokens: [0, 0, 0, 0] }]);
	const r = checkTokens([{ record, result }], otel(matching, stranger));
	assert.equal(r.ok, false);
	assert.match(r.text, /unknown session s9/);
	const forged = line([{ tokens: [0, 0, 0, 0] }], { "bench.arm": "B" });
	assert.match(
		checkTokens([{ record, result }], otel(matching, forged)).text,
		/bench attributes/,
	);
	const negative = line([{ tokens: [-5, 0, 0, 0] }]);
	assert.equal(
		checkTokens([{ record, result }], otel(matching, negative)).ok,
		false,
	);
});

test("a run with no -p JSON fails the gate", () => {
	const r = checkTokens([{ record, result: undefined }], otel(matching));
	assert.equal(r.ok, false);
	assert.match(r.text, /no -p JSON/);
});

test("bench tokens reads every record and the rotated telemetry files too", () => {
	const dir = mkdtempSync(join(tmpdir(), "equip-tokens-"));
	const rep = join(dir, "t1", "A", "1");
	mkdirSync(rep, { recursive: true });
	mkdirSync(join(dir, "otel"));
	writeFileSync(join(rep, "record.json"), JSON.stringify(record));
	writeFileSync(join(rep, "result.json"), JSON.stringify(result));
	writeFileSync(
		join(dir, "otel", "otel-2026-12-05T10-00-00.000.jsonl"),
		`${line([{ tokens: [600, 150, 3000, 800] }])}\n`,
	);
	writeFileSync(
		join(dir, "otel", "otel.jsonl"),
		`${line([{ tokens: [400, 50, 2000, 0] }])}\n`,
	);
	assert.equal(benchTokens(dir).ok, true, benchTokens(dir).text);
});

test("a run with zero modelUsage or no counted api_request fails, as a 401 run does", () => {
	const zero = { session_id: "s1", modelUsage: {} };
	const r = checkTokens([{ record, result: zero }], otel());
	assert.equal(r.ok, false);
	assert.match(r.text, /FAIL t1\/A\/1: no usage/);
	const onlyClassifier = otel(
		line([{ source: "auto_mode", tokens: [1, 1, 1, 1] }]),
	);
	assert.match(
		checkTokens([{ record, result }], onlyClassifier).text,
		/FAIL t1\/A\/1: no api_request/,
	);
});

test("two runs with the same session id fail", () => {
	const r = checkTokens(
		[
			{ record, result },
			{ record: { ...record, rep: 2 }, result },
		],
		otel(matching),
	);
	assert.equal(r.ok, false);
	assert.match(r.text, /FAIL t1\/A\/2: session s1 is also t1\/A\/1/);
});

test("a malformed telemetry line fails with its file and line number", () => {
	const r = checkTokens([{ record, result }], {
		"otel.jsonl": `${matching}\n{"resourceLogs": [`,
	});
	assert.equal(r.ok, false);
	assert.match(r.text, /FAIL otel.jsonl:2 malformed/);
});

test("a run that timed out is skipped, its events too, and does not fail the gate", () => {
	const other = { ...record, rep: 2 };
	const timedOut = { wall_seconds: 300.4, timeout_seconds: 300 };
	const runs = [
		{ record: { ...record, ...timedOut, exit_code: 124 }, result: undefined },
		{
			record: { ...other, ...timedOut, exit_code: 137 },
			result: { session_id: "" },
		},
		{ record: { ...record, rep: 3 }, result },
	];
	const resource3 = {
		"bench.run_id": "r1",
		"bench.arm": "A",
		"bench.task": "t1",
		"bench.rep": "3",
	};
	const r = checkTokens(
		runs,
		otel(
			line([{ session: "s9", tokens: [5, 5, 5, 5] }]),
			line([{ tokens: [1000, 200, 5000, 800] }], resource3),
		),
	);
	assert.equal(r.ok, true, r.text);
	assert.match(r.text, /SKIP t1\/A\/1: timed out, no modelUsage/);
	assert.match(r.text, /SKIP t1\/A\/2: timed out, no modelUsage/);
});

test("a 124 or 137 before the timeout, as an OOM kill, fails with no -p JSON", () => {
	for (const exit_code of [124, 137]) {
		const r = checkTokens(
			[
				{
					record: {
						...record,
						exit_code,
						wall_seconds: 42,
						timeout_seconds: 300,
					},
					result: undefined,
				},
			],
			otel(),
		);
		assert.equal(r.ok, false);
		assert.match(r.text, /FAIL t1\/A\/1: no -p JSON/);
	}
});

test("a run that ended in an error, with no result.json, fails the gate", () => {
	const dir = mkdtempSync(join(tmpdir(), "equip-tokens-"));
	mkdirSync(join(dir, "t1", "A", "1"), { recursive: true });
	mkdirSync(join(dir, "otel"));
	writeFileSync(
		join(dir, "t1", "A", "1", "record.json"),
		JSON.stringify({ ...record, error: "docker run failed" }),
	);
	const r = benchTokens(dir);
	assert.equal(r.ok, false);
	assert.match(r.text, /no -p JSON/);
});

test("a check where every run was skipped fails: no run was checked", () => {
	const timedOut = {
		wall_seconds: 300.4,
		timeout_seconds: 300,
		exit_code: 124,
	};
	const r = checkTokens(
		[{ record: { ...record, ...timedOut }, result: undefined }],
		{},
	);
	assert.equal(r.ok, false);
	assert.match(r.text, /SKIP t1\/A\/1/);
	assert.match(r.text, /FAIL no run was checked/);
});
