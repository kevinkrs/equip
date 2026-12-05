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
const matching = line([
	{ tokens: [600, 150, 3000, 800] },
	{ tokens: [400, 50, 2000, 0] },
]);

test("telemetry that sums to modelUsage passes, and a permission-classifier request is left out", () => {
	const r = checkTokens(
		[{ record, result }],
		[matching, line([{ source: "auto_mode", tokens: [99, 99, 99, 99] }])],
	);
	assert.equal(r.ok, true, r.text);
});

test("a mismatch over 2% in a token type fails, and 1% passes", () => {
	const off = (input: number) =>
		checkTokens(
			[{ record, result }],
			[
				line([
					{ tokens: [600, 150, 3000, 800] },
					{ tokens: [input, 50, 2000, 0] },
				]),
			],
		);
	assert.equal(off(450).ok, false);
	assert.match(off(450).text, /input 1050 vs 1000 \(5\.0%\) OFF/);
	assert.equal(off(421).ok, false);
	assert.equal(off(410).ok, true);
});

test("fake events from agent code fail the gate: an extra event, another session, or forged attributes", () => {
	const extra = line([{ tokens: [100, 0, 0, 0] }]);
	assert.equal(checkTokens([{ record, result }], [matching, extra]).ok, false);
	const stranger = line([{ session: "s9", tokens: [0, 0, 0, 0] }]);
	const r = checkTokens([{ record, result }], [matching, stranger]);
	assert.equal(r.ok, false);
	assert.match(r.text, /unknown session s9/);
	const forged = line([{ tokens: [0, 0, 0, 0] }], { "bench.arm": "B" });
	assert.match(
		checkTokens([{ record, result }], [matching, forged]).text,
		/bench attributes/,
	);
	const negative = line([{ tokens: [-5, 0, 0, 0] }]);
	assert.equal(
		checkTokens([{ record, result }], [matching, negative]).ok,
		false,
	);
});

test("a run with no -p JSON fails the gate", () => {
	const r = checkTokens([{ record, result: undefined }], [matching]);
	assert.equal(r.ok, false);
	assert.match(r.text, /no -p JSON/);
});

test("bench tokens reads every record and the rotated telemetry files too", () => {
	const dir = mkdtempSync(join(tmpdir(), "orca-tokens-"));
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
