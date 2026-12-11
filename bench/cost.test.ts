import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectorUsage, priceRequest } from "./cost";
import { applyCollector, CSV_HEADER } from "./run";
import { benchTokens, checkTokens } from "./tokens";

const str = (stringValue: string) => ({ stringValue });
const int = (n: number) => ({ intValue: String(n) });
const attrs = (
	o: Record<string, { stringValue?: string; intValue?: string }>,
) => Object.entries(o).map(([key, value]) => ({ key, value }));
// Claude Code's api_request event: input_tokens is already the uncached part.
const event = (
	model: string,
	t: [number, number, number, number],
	source = "sdk",
) => ({
	body: str("claude_code.api_request"),
	attributes: attrs({
		"event.name": str("api_request"),
		query_source: str(source),
		model: str(model),
		input_tokens: int(t[0]),
		output_tokens: int(t[1]),
		cache_read_tokens: int(t[2]),
		cache_creation_tokens: int(t[3]),
	}),
});
const logs = (resource: Record<string, string>, events: object[]) =>
	JSON.stringify({
		resourceLogs: [
			{
				resource: {
					attributes: attrs(
						Object.fromEntries(
							Object.entries(resource).map(([k, v]) => [k, str(v)]),
						),
					),
				},
				scopeLogs: [{ logRecords: events }],
			},
		],
	});
// An Equip triage chat span: input_tokens is the total, cache reads and writes included.
const traces = (service: string, spans: object[], scope = "equip") =>
	JSON.stringify({
		resourceSpans: [
			{
				resource: { attributes: attrs({ "service.name": str(service) }) },
				scopeSpans: [{ scope: { name: scope }, spans }],
			},
		],
	});
const chat = (model: string, t: [number, number, number, number]) => ({
	name: `chat ${model}`,
	attributes: attrs({
		"gen_ai.operation.name": str("chat"),
		"gen_ai.request.model": str(model),
		"gen_ai.usage.input_tokens": int(t[0]),
		"gen_ai.usage.output_tokens": int(t[1]),
		"gen_ai.usage.cache_read.input_tokens": int(t[2]),
		"gen_ai.usage.cache_creation.input_tokens": int(t[3]),
	}),
});

test("a request is priced per part at the pinned rates, Haiku's long prompts at the higher ones", () => {
	const r = {
		input: 1_000_000,
		output: 1_000_000,
		cache_read: 1_000_000,
		cache_write: 1_000_000,
	};
	assert.equal(priceRequest("claude-sonnet-5-5", r), 2 + 10 + 0.1 + 2.5);
	assert.equal(
		priceRequest("anthropic:claude-fable-5-2", r),
		8 + 40 + 0.2 + 10,
	);
	assert.equal(priceRequest("claude-opus-5-5-20261101", r), 4 + 20 + 0.2 + 5);
	// The prompt counts cache reads and writes too: 60k + 50k is over 100k.
	const long = {
		input: 60_000,
		output: 1_000_000,
		cache_read: 50_000,
		cache_write: 0,
	};
	assert.equal(
		priceRequest("claude-haiku-5-5", long),
		(60_000 * 0.5 + 1_000_000 * 2.5 + 50_000 * 0.05) / 1e6,
	);
	const short = { ...long, cache_read: 40_000 };
	assert.equal(
		priceRequest("claude-haiku-5-5", short),
		(60_000 * 0.1 + 1_000_000 * 0.5 + 40_000 * 0.01) / 1e6,
	);
	assert.equal(priceRequest("gpt-5", r), undefined);
});

test("collector usage is summed per cell: bench attributes, the equip run id, and the triage service name", () => {
	const files = {
		"otel.jsonl": [
			logs(
				{
					"bench.run_id": "r1",
					"bench.task": "t1",
					"bench.arm": "A",
					"bench.rep": "1",
				},
				[event("claude-sonnet-5-5", [100, 10, 1000, 200])],
			),
			logs({ "equip.run_id": "r1-t1-D-1", "equip.agent_id": "work-1" }, [
				event("claude-haiku-5-5", [50, 5, 0, 0]),
				event("claude-haiku-5-5", [50, 5, 0, 0]),
			]),
			traces("equip-triage-r1-t1-D-1", [
				chat("claude-fable-5-2", [1000, 100, 600, 300]),
				{ name: "triage", attributes: [] },
			]),
			traces("equip-triage-other", [chat("claude-fable-5-2", [9, 9, 0, 0])]),
		].join("\n"),
	};
	const a = collectorUsage(files, ["bench:r1/t1/A/1"]);
	assert.deepEqual(a.tokens, {
		input: 100,
		output: 10,
		cache_read: 1000,
		cache_write: 200,
	});
	assert.equal(a.cost_usd, (100 * 2 + 10 * 10 + 1000 * 0.1 + 200 * 2.5) / 1e6);
	assert.deepEqual(a.unpriced, []);

	const claude = collectorUsage(files, ["equip:r1-t1-D-1"]);
	assert.deepEqual(claude.tokens, {
		input: 100,
		output: 10,
		cache_read: 0,
		cache_write: 0,
	});
	const triage = collectorUsage(files, ["svc:equip-triage-r1-t1-D-1"]);
	// Uncached input is the total less the cache reads and writes: 1000 - 600 - 300.
	assert.deepEqual(triage.tokens, {
		input: 100,
		output: 100,
		cache_read: 600,
		cache_write: 300,
	});
	assert.equal(
		triage.cost_usd,
		(100 * 8 + 100 * 40 + 600 * 0.2 + 300 * 10) / 1e6,
	);
	assert.equal(triage.requests, 1);

	const none = collectorUsage(files, ["svc:nobody"]);
	assert.equal(none.requests, 0);
	const odd = collectorUsage(
		{
			"otel.jsonl": logs({ "equip.run_id": "x" }, [
				event("mystery-1", [1, 1, 0, 0]),
			]),
		},
		["equip:x"],
	);
	assert.deepEqual(odd.unpriced, ["mystery-1"]);
	assert.equal(odd.cost_usd, undefined);
	// The permission classifier is billed, but Claude Code's own total_cost_usd leaves it out.
	const classifier = collectorUsage(
		{
			"otel.jsonl": logs({ "equip.run_id": "x" }, [
				event("claude-sonnet-5-5", [1000, 0, 0, 0]),
				event("claude-sonnet-5-5", [1000, 0, 0, 0], "auto_mode_classifier"),
			]),
		},
		["equip:x"],
	);
	assert.equal(classifier.cost_usd, 0.004);
	assert.equal(classifier.cost_usd_no_classifier, 0.002);
});

test("a triage call is counted once: the Anthropic SDK's own span of the same call is skipped", () => {
	// As in the first paid D cell: the SDK traces the call too, with cache_write instead of cache_creation.
	const sdk = {
		name: "anthropic.messages.create",
		attributes: attrs({
			"gen_ai.request.model": str("claude-fable-5-2"),
			"gen_ai.usage.input_tokens": int(5907),
			"gen_ai.usage.output_tokens": int(713),
			"gen_ai.usage.cache_read.input_tokens": int(0),
			"gen_ai.usage.cache_write.input_tokens": int(5903),
		}),
	};
	const files = {
		"otel.jsonl": [
			traces("equip-triage-c", [sdk], "com.anthropic.sdk.typescript"),
			traces("equip-triage-c", [
				chat("claude-fable-5-2", [5907, 713, 0, 5903]),
			]),
		].join("\n"),
	};
	assert.deepEqual(collectorUsage(files, ["svc:equip-triage-c"]).tokens, {
		input: 4,
		output: 713,
		cache_read: 0,
		cache_write: 5903,
	});
});

test("results.csv takes tokens and cost from the collector, and a run record off by more than 2% is flagged", () => {
	const runDir = mkdtempSync(join(tmpdir(), "equip-cost-"));
	const header = CSV_HEADER;
	writeFileSync(
		join(runDir, "results.csv"),
		[
			header,
			// In-container cost 0.0009 matches the collector's for A.
			"r1,t1,actual,true,false,A,1,claude-sonnet-5-5,true,1,1,1,1,0.0009,3,10.0,0,",
			"r1,t1,actual,true,false,D,1,equip,true,,,,,0.00001,4,20.0,0,",
			"",
		].join("\n"),
	);
	const record = (arm: string, extra: object) => {
		const d = join(runDir, "t1", arm, "1");
		mkdirSync(d, { recursive: true });
		writeFileSync(
			join(d, "record.json"),
			JSON.stringify({ run_id: "r1", task: "t1", arm, rep: 1, ...extra }),
		);
		return join(d, "record.json");
	};
	writeFileSync(
		join(record("A", {}), "..", "result.json"),
		JSON.stringify({ type: "result", total_cost_usd: 0.0009 }),
	);
	const d = record("D", {
		equip: {
			run_id: "r1-t1-D-1",
			in_container: {
				claude_cost_usd: 0.00001,
				triage_input_tokens: 1000,
				triage_output_tokens: 100,
			},
		},
	});
	mkdirSync(join(runDir, "otel"));
	writeFileSync(
		join(runDir, "otel", "otel.jsonl"),
		[
			logs(
				{
					"bench.run_id": "r1",
					"bench.task": "t1",
					"bench.arm": "A",
					"bench.rep": "1",
				},
				[event("claude-sonnet-5-5", [100, 10, 1000, 200])],
			),
			logs({ "equip.run_id": "r1-t1-D-1" }, [
				event("claude-haiku-5-5", [50, 5, 0, 0]),
				event("claude-haiku-5-5", [50, 5, 0, 0]),
			]),
			traces("equip-triage-r1-t1-D-1", [
				chat("claude-fable-5-2", [1000, 100, 600, 300]),
			]),
		].join("\n"),
	);
	const flagged = applyCollector(runDir);
	const [h, a, dRow] = readFileSync(join(runDir, "results.csv"), "utf8")
		.trim()
		.split("\n");
	assert.equal(h, header);
	assert.equal(
		a,
		"r1,t1,actual,true,false,A,1,claude-sonnet-5-5,true,100,10,1000,200,0.0009,3,10.0,0,ok",
	);
	// The claude processes plus the triage: 1.5e-5 + 0.00792. The claude part is 50% off its record.
	assert.equal(
		dRow,
		"r1,t1,actual,true,false,D,1,equip,true,200,110,600,300,0.007935,4,20.0,0,off",
	);
	const collector = JSON.parse(readFileSync(d, "utf8")).collector;
	assert.equal(collector.cross_check.status, "off");
	assert.match(collector.cross_check.details.join("\n"), /claude cost/);
	assert.deepEqual(flagged, ["t1/D/1"]);
	assert.match(
		benchTokens(runDir).text,
		/^FAIL t1\/D\/1: cross-check off: claude cost: collector 0\.000015 vs run record 0\.00001$/m,
	);
});

test("gate 2 skips arm D rows and their events, and says so", () => {
	const r = checkTokens(
		[
			{
				record: { run_id: "r1", task: "t1", arm: "D", rep: 1 },
				result: undefined,
			},
		],
		{
			"otel.jsonl": logs({ "equip.run_id": "r1-t1-D-1" }, [
				event("claude-haiku-5-5", [50, 5, 0, 0]),
			]),
		},
	);
	assert.match(
		r.text,
		/^SKIP t1\/D\/1: arm D is priced from the collector and cross-checked against its run record$/m,
	);
	assert.doesNotMatch(r.text, /unknown session/);
	assert.ok(r.ok, r.text);
});

// One run of task t1, rep 1: its rows, the record of each arm, and the collector's lines.
const priced = (
	rows: string[],
	records: Record<string, object>,
	otel: string[],
) => {
	const runDir = mkdtempSync(join(tmpdir(), "equip-cost-"));
	writeFileSync(
		join(runDir, "results.csv"),
		`${[CSV_HEADER, ...rows].join("\n")}\n`,
	);
	for (const [arm, r] of Object.entries(records)) {
		mkdirSync(join(runDir, "t1", arm, "1"), { recursive: true });
		writeFileSync(
			join(runDir, "t1", arm, "1", "record.json"),
			JSON.stringify({ run_id: "r1", task: "t1", arm, rep: 1, ...r }),
		);
	}
	mkdirSync(join(runDir, "otel"));
	writeFileSync(join(runDir, "otel", "otel.jsonl"), otel.join("\n"));
	const flagged = applyCollector(runDir);
	const record = (arm: string) =>
		JSON.parse(
			readFileSync(join(runDir, "t1", arm, "1", "record.json"), "utf8"),
		);
	return { runDir, flagged, record };
};
const D_ROW = "r1,t1,actual,true,false,D,1,equip,true,,,,,,4,20.0,0,";
// The claude processes of cell r1-t1-D-1: one Haiku request at $0.0000075.
const D_CLAUDE = logs({ "equip.run_id": "r1-t1-D-1" }, [
	event("claude-haiku-5-5", [50, 5, 0, 0]),
]);

test("a triaged D cell with no triage spans in the collector is off", () => {
	const { record } = priced(
		[D_ROW],
		{
			D: {
				equip: {
					run_id: "r1-t1-D-1",
					setup: { seam: false },
					in_container: {
						claude_cost_usd: 0.0000075,
						triage_input_tokens: 1000,
						triage_output_tokens: 100,
					},
				},
			},
		},
		[D_CLAUDE],
	);
	assert.equal(record("D").collector.cross_check.status, "off");
	assert.match(
		record("D").collector.cross_check.details.join("\n"),
		/triage input tokens: collector 0 vs run record 1000/,
	);
});

test("a timed-out D cell is not cross-checked on its claude cost", () => {
	const { record, flagged } = priced(
		[D_ROW.replace(",20.0,0,", ",600.0,124,")],
		{
			D: {
				exit_code: 124,
				wall_seconds: 600,
				timeout_seconds: 600,
				equip: {
					run_id: "r1-t1-D-1",
					setup: { seam: true },
					// The killed process never wrote its result, so its cost is missing from the record.
					in_container: { claude_cost_usd: 0.000001 },
				},
			},
		},
		[D_CLAUDE],
	);
	assert.equal(record("D").collector.cross_check.status, "none");
	assert.deepEqual(flagged, []);
});

test("a D cell that threw is off, and its collector usage is still found by its cell id", () => {
	const { record, flagged } = priced(
		["r1,t1,actual,true,false,D,1,equip,false,,,,,,,,-1,"],
		{ D: { error: "boom" } },
		[D_CLAUDE],
	);
	assert.equal(record("D").collector.cross_check.status, "off");
	assert.equal(record("D").collector.requests, 1);
	assert.deepEqual(flagged, ["t1/D/1"]);
});

test("an interrupted run keeps its results.csv, and bench tokens re-prices it in place from the collector", () => {
	const runDir = mkdtempSync(join(tmpdir(), "equip-cost-"));
	// As benchRun leaves it after Ctrl-C: rows with the in-container numbers, no final step.
	writeFileSync(
		join(runDir, "results.csv"),
		`${CSV_HEADER}\nr1,t1,actual,true,false,A,1,claude-sonnet-5-5,true,1,1,1,1,0.0009,3,10.0,0,\n`,
	);
	const cell = join(runDir, "t1", "A", "1");
	mkdirSync(cell, { recursive: true });
	writeFileSync(
		join(cell, "record.json"),
		JSON.stringify({
			run_id: "r1",
			task: "t1",
			arm: "A",
			rep: 1,
			session_id: "s1",
		}),
	);
	writeFileSync(
		join(cell, "result.json"),
		JSON.stringify({
			type: "result",
			session_id: "s1",
			total_cost_usd: 0.0009,
		}),
	);
	mkdirSync(join(runDir, "otel"));
	writeFileSync(
		join(runDir, "otel", "otel.jsonl"),
		logs(
			{
				"bench.run_id": "r1",
				"bench.task": "t1",
				"bench.arm": "A",
				"bench.rep": "1",
			},
			[event("claude-sonnet-5-5", [100, 10, 1000, 200])],
		),
	);
	const want = `${CSV_HEADER}\nr1,t1,actual,true,false,A,1,claude-sonnet-5-5,true,100,10,1000,200,0.0009,3,10.0,0,ok\n`;
	benchTokens(runDir);
	assert.equal(readFileSync(join(runDir, "results.csv"), "utf8"), want);
	// Again: the own cost comes from result.json, not the column it overwrote.
	benchTokens(runDir);
	assert.equal(readFileSync(join(runDir, "results.csv"), "utf8"), want);
});

test("re-pricing a run without collector output keeps its token and cost cells and marks the row off", () => {
	const runDir = mkdtempSync(join(tmpdir(), "equip-cost-"));
	const row =
		"r1,t1,actual,true,false,A,1,claude-sonnet-5-5,true,1,2,3,4,0.0009,3,10.0,0";
	writeFileSync(join(runDir, "results.csv"), `${CSV_HEADER}\n${row},\n`);
	const cell = join(runDir, "t1", "A", "1");
	mkdirSync(cell, { recursive: true });
	writeFileSync(
		join(cell, "record.json"),
		JSON.stringify({ run_id: "r1", task: "t1", arm: "A", rep: 1 }),
	);
	writeFileSync(
		join(cell, "result.json"),
		JSON.stringify({ type: "result", total_cost_usd: 0.0009 }),
	);
	applyCollector(runDir);
	assert.equal(
		readFileSync(join(runDir, "results.csv"), "utf8"),
		`${CSV_HEADER}\n${row},off\n`,
	);
});
