import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessageChunk } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	type ReadableSpan,
	type TracerProvider,
} from "@opentelemetry/sdk-trace";
import { tool } from "langchain";
import { z } from "zod";
import { triage } from "./agent";
import { config } from "./settings";
import { OtelCallbackHandler, span, startTracing } from "./tracing";

const exporter = new InMemorySpanExporter();
const ticket = "Fix the typo on the login page";
const assessment = {
	risk: { score: 1, reason: "copy" },
	clarity: { score: 5, reason: "exact" },
	sensitive: [],
	packages: [
		{
			id: "typo",
			name: "Fix typo",
			area: "frontend",
			complexity: 1,
			reason: "one string",
			dependsOn: [],
			files: 1,
			paths: [],
			humanHours: 0.1,
		},
	],
};

// The fake answers like a real provider. Patched on the prototype, since bindTools makes a new instance.
const fake = Object.getPrototypeOf(fakeModel());
// fakeModel stubs withStructuredOutput; the real one makes the chat call the triage makes.
fake.withStructuredOutput = BaseChatModel.prototype.withStructuredOutput;
fake.getLsParams = () => ({
	ls_model_type: "chat",
	ls_provider: "anthropic",
	ls_model_name: "claude-test",
});
const model = (answer: AIMessageChunk | Error) => fakeModel().respond(answer);
// The structured-output parser of @langchain/core only accepts an AIMessageChunk.
const answer = new AIMessageChunk({
	content: "",
	tool_calls: [{ name: "extract", args: assessment, id: "call-1" }],
	usage_metadata: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
	response_metadata: { model_name: "claude-test-20261201" },
});

const run = (m: ReturnType<typeof model>) =>
	triage(ticket, mkdtempSync(join(tmpdir(), "tracing-")), m);

let provider: TracerProvider | undefined;
// The real startup, with the in-memory exporter in place of OTLP.
const register = (env: Record<string, string> = {}) => {
	provider = startTracing(true, exporter, env);
};
const flush = () => provider?.forceFlush();
const spans = () => exporter.getFinishedSpans();
const named = (name: string) => {
	const s = spans().find((x) => x.name === name);
	assert.ok(s, `no span ${name} in ${spans().map((x) => x.name)}`);
	return s;
};
const parent = (s: ReadableSpan) => s.parentSpanContext?.spanId;

beforeEach(() => {
	trace.disable();
	context.disable();
	exporter.reset();
	provider = undefined;
	config.harness = "model";
});

test("tracing is a no-op when the config turns OTLP off", async () => {
	assert.equal(startTracing(false), undefined);
	const t = await run(model(answer));
	assert.equal(t.triage.traceId, undefined);
	assert.equal(spans().length, 0);
});

test("the chat call is a child of assess_ticket, a step of triage", async () => {
	register();
	await run(model(answer));
	await flush();
	const assess = named("assess_ticket");
	assert.equal(parent(assess), named("triage").spanContext().spanId);
	assert.equal(parent(named("chat claude-test")), assess.spanContext().spanId);
});

test("one trace: the steps are children of triage", async () => {
	register();
	const t = await run(model(answer));
	await flush();
	const root = named("triage");
	assert.equal(parent(root), undefined);
	assert.match(t.triage.traceId ?? "", /^[0-9a-f]{32}$/);
	assert.equal(t.triage.traceId, root.spanContext().traceId);
	for (const name of [
		"fetch_asana_ticket",
		"load_project_profile",
		"assess_ticket",
		"apply_ruleset",
	]) {
		const s = named(name);
		assert.equal(s.spanContext().traceId, t.triage.traceId);
		assert.equal(parent(s), root.spanContext().spanId);
	}
	assert.equal(root.attributes["equip.hardness"], 1);
	assert.equal(root.attributes["equip.pattern"], "solo");
	assert.equal(root.attributes["equip.reviewers"], 0);
	assert.equal(root.attributes["equip.advisor"], undefined);
});

test("equip.reviewers counts every reviewer-role agent, the v7 design steps included", async () => {
	register();
	const [typo] = assessment.packages;
	const complex = {
		...assessment,
		risk: { score: 4, reason: "billing" },
		sensitive: ["money"],
		packages: [
			{ ...typo, id: "api", area: "backend", complexity: 4, humanHours: 10 },
			{ ...typo, id: "ui", humanHours: 8 },
		],
	};
	const risky = { ...assessment, risk: { score: 4, reason: "shared" } };
	for (const [args, reviewers] of [
		[complex, 3],
		[risky, 1],
	] as const) {
		exporter.reset();
		await run(
			model(
				new AIMessageChunk({
					content: "",
					tool_calls: [{ name: "extract", args, id: "call-1" }],
				}),
			),
		);
		await flush();
		assert.equal(named("triage").attributes["equip.reviewers"], reviewers);
	}
});

test("the chat span carries the GenAI attributes and no message content", async () => {
	register();
	await run(model(answer));
	await flush();
	const chat = named("chat claude-test");
	assert.equal(chat.kind, SpanKind.CLIENT);
	assert.deepEqual(chat.attributes, {
		"gen_ai.operation.name": "chat",
		"gen_ai.provider.name": "anthropic",
		"gen_ai.request.model": "claude-test",
		"gen_ai.response.model": "claude-test-20261201",
		"gen_ai.usage.input_tokens": 120,
		"gen_ai.usage.output_tokens": 30,
	});
});

test("the chat span splits out cache reads and writes when the provider reports them", async () => {
	register();
	await run(
		model(
			new AIMessageChunk({
				content: "",
				tool_calls: [{ name: "extract", args: assessment, id: "call-1" }],
				// LangChain's input_tokens is the total, cache reads and writes included.
				usage_metadata: {
					input_tokens: 1120,
					output_tokens: 30,
					total_tokens: 1150,
					input_token_details: { cache_read: 900, cache_creation: 100 },
				},
				response_metadata: { model_name: "claude-test-20261201" },
			}),
		),
	);
	await flush();
	const a = named("chat claude-test").attributes;
	assert.equal(a["gen_ai.usage.input_tokens"], 1120);
	assert.equal(a["gen_ai.usage.cache_read.input_tokens"], 900);
	assert.equal(a["gen_ai.usage.cache_creation.input_tokens"], 100);
});

test("a tool run is an execute_tool span under the active span", async () => {
	register();
	const lookup = tool(async ({ q }) => `found ${q}`, {
		name: "lookup",
		description: "look something up",
		schema: z.object({ q: z.string() }),
	});
	await span("step", () =>
		lookup.invoke(
			{ id: "call-7", name: "lookup", args: { q: "auth" }, type: "tool_call" },
			{ callbacks: [new OtelCallbackHandler()] },
		),
	);
	await flush();
	const t = named("execute_tool lookup");
	assert.equal(t.kind, SpanKind.INTERNAL);
	assert.equal(parent(t), named("step").spanContext().spanId);
	assert.deepEqual(t.attributes, {
		"gen_ai.operation.name": "execute_tool",
		"gen_ai.tool.name": "lookup",
		"gen_ai.tool.call.id": "call-7",
	});
});

test("a failed model call marks its span and triage as errors, without the message", async () => {
	register();
	const secret = "Jane Doe's ticket text";
	await assert.rejects(run(model(new TypeError(secret))), /Jane Doe/);
	await flush();
	for (const name of ["chat claude-test", "triage"]) {
		const s = named(name);
		assert.equal(s.status.code, SpanStatusCode.ERROR);
		assert.equal(s.events[0]?.name, "exception");
		assert.equal(s.attributes["error.type"], "TypeError");
		assert.doesNotMatch(JSON.stringify([s.status, s.events]), /Jane Doe/);
	}
});

test("spans carry the service name equip by default", async () => {
	register();
	await span("step", async () => {});
	await flush();
	assert.equal(named("step").resource.attributes["service.name"], "equip");
});

test("OTEL_SERVICE_NAME sets the service name", async () => {
	register({ OTEL_SERVICE_NAME: "equip-ci" });
	await span("step", async () => {});
	await flush();
	assert.equal(named("step").resource.attributes["service.name"], "equip-ci");
});

// An old .env can still switch on LangChain's own LangSmith tracer, a second trace that sends the ticket text.
test("LANGSMITH_TRACING=true attaches no LangSmith tracer to LangChain runs", () => {
	const agent = new URL("agent.ts", import.meta.url).pathname;
	const handlers = `await import(${JSON.stringify(agent)});
		const { CallbackManager } = await import("@langchain/core/callbacks/manager");
		console.log(JSON.stringify(CallbackManager.configure()?.handlers.map((h) => h.name) ?? []));`;
	const r = spawnSync("bun", ["-e", handlers], {
		cwd: new URL("../..", import.meta.url).pathname,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			LANGSMITH_TRACING: "true",
			LANGCHAIN_TRACING_V2: "true",
		},
	});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), []);
});
