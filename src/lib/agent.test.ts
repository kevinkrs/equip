import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { applyRuleset, chatModel, ticketOf, triage } from "./agent";
import { taskUrl } from "./asana";
import { config } from "./settings";
import type { Assessment } from "./setup";

type P = [
	id: string,
	area: Assessment["packages"][number]["area"],
	complexity: number,
	dependsOn?: string[],
];
const a = (
	risk: number,
	clarity: number,
	packages: P[],
	sensitive: Assessment["sensitive"] = [],
): Assessment => ({
	risk: { score: risk, reason: "r" },
	clarity: { score: clarity, reason: "c" },
	sensitive,
	packages: packages.map(([id, area, complexity, dependsOn = []]) => ({
		id,
		name: id,
		area,
		complexity,
		reason: "",
		dependsOn,
		files: 1,
		paths: [],
		humanHours: 1,
	})),
});
const stages = (plan: ReturnType<typeof applyRuleset>) =>
	plan.setup.steps.map(
		(s) =>
			`${s.stage}:${s.agents.map((x) => x.model.replace("anthropic:claude-", "")).join("+")}`,
	);
const rules = (plan: ReturnType<typeof applyRuleset>) =>
	plan.decisions.map((d) => d.rule);

test("a trivial ticket is one haiku worker and one review", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]));
	assert.equal(plan.setup.pattern, "solo");
	assert.deepEqual(stages(plan), [
		"work:haiku-5-5",
		"test:haiku-5-5",
		"review:opus-5-5",
	]);
	assert.deepEqual([plan.hardness.score, plan.hardness.label], [1, "trivial"]);
	assert.deepEqual(rules(plan), [
		"P1-solo",
		"S1-light-worker",
		"T1-existing-checks",
		"V2-single-review",
	]);
});

test("a chain of dependent packages goes to one agent, sized by the hardest", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["db", "data", 2],
			["api", "backend", 3, ["db"]],
			["ui", "frontend", 2, ["api"]],
		]),
	);
	assert.equal(plan.setup.pattern, "pipeline");
	assert.deepEqual(stages(plan), [
		"work:sonnet-5-5",
		"test:sonnet-5-5",
		"review:opus-5-5",
	]);
	assert.equal(plan.setup.steps[0].agents[0].packages.length, 3);
});

test("independent packages run in parallel waves under an orchestrator", () => {
	const plan = applyRuleset(
		a(
			5,
			2,
			[
				["stripe", "third_party", 4],
				["state", "backend", 5, ["stripe"]],
				["ui", "frontend", 3, ["stripe"]],
				["admin", "frontend", 2],
			],
			["money", "production_data"],
		),
	);
	assert.equal(plan.setup.pattern, "parallel");
	assert.deepEqual(stages(plan), [
		"clarify:sonnet-5-5",
		"advise:fable-5-2",
		"orchestrate:opus-5-5",
		"work:sonnet-5-5+haiku-5-5",
		"work:opus-5-5+sonnet-5-5",
		"test:sonnet-5-5+sonnet-5-5",
		"review:opus-5-5+opus-5-5",
	]);
	assert.equal(plan.hardness.label, "very hard");
	assert.match(
		plan.setup.summary,
		/2 waves, tests \+ end-to-end run, claude-opus-5-5 review loop \+ security review$/,
	);
	const security = plan.decisions.find((d) => d.rule === "V3-security-review");
	assert.equal(security?.because, "a mistake could damage money");
});

test("two easy parallel packages only need a sonnet orchestrator", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["button", "frontend", 2],
			["csv", "backend", 2],
		]),
	);
	assert.deepEqual(stages(plan), [
		"orchestrate:sonnet-5-5",
		"work:haiku-5-5+haiku-5-5",
		"test:haiku-5-5",
		"review:opus-5-5",
	]);
});

test("a dependency cycle still produces a plan", () => {
	const plan = applyRuleset(
		a(1, 5, [
			["x", "backend", 1, ["y"]],
			["y", "backend", 1, ["x"]],
		]),
	);
	assert.equal(plan.setup.waves, 1);
});

test("fable advises only on hard decisions", () => {
	const advised = (x: Assessment) =>
		applyRuleset(x).setup.steps.some((s) => s.stage === "advise");
	assert.equal(advised(a(4, 5, [["x", "backend", 1]])), true);
	assert.equal(advised(a(1, 5, [["x", "backend", 5]])), true);
	assert.equal(
		advised(
			a(1, 5, [
				["x", "backend", 4],
				["y", "frontend", 1],
				["z", "data", 1],
			]),
		),
		true,
	);
	assert.equal(advised(a(3, 3, [["x", "backend", 4]])), false);
});

test("another provider's models replace single tiers", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]), {
		light: "google-genai:gemini-flash",
		standard: "anthropic:claude-sonnet-5-5",
		strong: "openai:gpt-5",
		frontier: "anthropic:claude-fable-5-2",
	});
	assert.deepEqual(stages(plan), [
		"work:google-genai:gemini-flash",
		"test:google-genai:gemini-flash",
		"review:openai:gpt-5",
	]);
	assert.match(
		plan.setup.summary,
		/^1 gemini-flash worker, .*one gpt-5 review$/,
	);
	assert.equal(plan.setup.steps[0].agents[0].tier, "light");
});

test("prose names the model without its provider", () => {
	const plan = applyRuleset(
		a(5, 2, [
			["x", "backend", 5],
			["y", "frontend", 1],
		]),
	);
	assert.doesNotMatch(plan.setup.summary, /anthropic:/);
	for (const d of plan.decisions) assert.doesNotMatch(d.decision, /anthropic:/);
	assert.match(plan.setup.summary, /claude-opus-5-5 review loop/);
});

test("every agent has a unique id, the rule that placed it, and package ids", () => {
	const plan = applyRuleset(
		a(3, 4, [
			["a", "backend", 1],
			["b", "frontend", 3],
			["c", "backend", 1, ["a"]],
		]),
	);
	const agents = plan.setup.steps.flatMap((s) => s.agents);
	assert.deepEqual(
		agents.map((x) => `${x.id} ${x.rule} ${x.packages.join(",")}`),
		[
			"orchestrate-1 O2-standard-orchestrator ",
			"work-1 S1-light-worker a",
			"work-2 S2-standard-worker b",
			"work-3 S1-light-worker c",
			"test-1 T2-new-tests ",
			"review-1 V2-single-review ",
		],
	);
	for (const x of agents)
		assert.ok(
			plan.decisions.some((d) => d.rule === x.rule),
			x.id,
		);
});

test("an Asana link with surrounding whitespace is recorded as an Asana ticket", () => {
	assert.deepEqual(ticketOf(`  ${taskUrl("1001")}\n`, "Fix typo\n\nDetails"), {
		source: "asana",
		id: "1001",
		url: taskUrl("1001"),
		title: "Fix typo",
		text: "Fix typo\n\nDetails",
	});
});

test("one driver at the hardness score names the value that lowers it", () => {
	const plan = applyRuleset(a(4, 5, [["x", "backend", 1]]));
	assert.deepEqual(plan.hardness.lighter, [
		{ driver: "risk", now: 4, target: 3 },
	]);
});

test("tied drivers are all listed, and lighterIf collects the decisions' hints", () => {
	const plan = applyRuleset(a(3, 2, [["x", "backend", 4]]));
	assert.equal(plan.hardness.score, 4);
	assert.deepEqual(plan.hardness.lighter, [
		{ driver: "clarity", now: 2, target: 3 },
		{ driver: "hardest package", now: 4, target: 3 },
	]);
	assert.deepEqual(plan.lighterIf, [
		"acceptance criteria in the ticket (clarity 3+) remove this step",
		"risk 2 or lower with no package above complexity 2 needs the existing checks only",
	]);
});

test("a trivial ticket has nothing lighter and no lighterIf", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]));
	assert.deepEqual(plan.hardness.lighter, []);
	assert.deepEqual(plan.lighterIf, []);
});

test("an anthropic: model id resolves to a ChatAnthropic for that model, bundled, not imported at run time", async () => {
	// ChatAnthropic wants a key when it is built; a made-up one, never sent.
	const key = process.env.ANTHROPIC_API_KEY;
	process.env.ANTHROPIC_API_KEY = "sk-ant-test-not-a-key";
	const chat = await chatModel("anthropic:claude-haiku-5-5");
	if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
	else process.env.ANTHROPIC_API_KEY = key;
	assert.ok(chat instanceof ChatAnthropic);
	assert.equal(chat.model, "claude-haiku-5-5");
	const given = new ChatAnthropic({
		model: "claude-opus-5-5",
		apiKey: "sk-ant-test-not-a-key",
	});
	assert.equal(await chatModel(given), given);
});

// What every fake provider below answers.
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

// Fable 5.2, Opus 5.5 and Sonnet 5.5 reject a forced tool_choice (any or tool) with a 400.
for (const harness of ["model", "deepagents"] as const)
	test(`the ${harness} harness asks Anthropic for native structured output, never a forced tool call`, async () => {
		const bodies: Record<string, unknown>[] = [];
		const chat = new ChatAnthropic({
			model: "claude-fable-5-2",
			apiKey: "sk-ant-test-not-a-key",
			clientOptions: {
				fetch: async (_url: unknown, init?: { body?: unknown }) => {
					bodies.push(JSON.parse(String(init?.body)));
					return new Response(
						JSON.stringify({
							id: "msg_1",
							type: "message",
							role: "assistant",
							model: "claude-fable-5-2",
							// Fable always thinks, so a real answer leads with a thinking block.
							content: [
								{ type: "thinking", thinking: "", signature: "sig" },
								{ type: "text", text: JSON.stringify(assessment) },
							],
							stop_reason: "end_turn",
							stop_sequence: null,
							usage: { input_tokens: 10, output_tokens: 5 },
						}),
						{ headers: { "content-type": "application/json" } },
					);
				},
			},
		});
		const saved = { harness: config.harness, webSearch: config.webSearch };
		Object.assign(config, { harness, webSearch: undefined });
		try {
			const r = await triage(
				"Fix the typo on the login page",
				mkdtempSync(join(tmpdir(), "agent-")),
				chat,
			);
			assert.equal(r.assessment.packages[0].id, "typo");
		} finally {
			Object.assign(config, saved);
		}
		assert.ok(bodies.length);
		for (const b of bodies) {
			const choice = b.tool_choice as { type?: string } | undefined;
			assert.ok(
				!["any", "tool"].includes(choice?.type ?? ""),
				JSON.stringify(choice),
			);
			const format = (
				b.output_config as { format?: { type: string; schema: object } }
			)?.format;
			assert.equal(format?.type, "json_schema");
			// Anthropic's structured outputs take no numeric bounds; the SDK moves them into descriptions.
			assert.doesNotMatch(
				JSON.stringify(format?.schema),
				/"(minimum|maximum)"/,
			);
		}
	});

// Only Anthropic moved to native output: every other provider keeps the forced tool call it had.
for (const harness of ["model", "deepagents"] as const)
	test(`the ${harness} harness still forces the structured-output tool on a non-Anthropic model`, async () => {
		const bodies: Record<string, unknown>[] = [];
		const chat = new ChatOpenAI({
			model: "gpt-test",
			apiKey: "sk-test-not-a-key",
			configuration: {
				fetch: async (_url: unknown, init?: { body?: unknown }) => {
					const body = JSON.parse(String(init?.body));
					bodies.push(body);
					// Without a structured-output tool, it answers in plain JSON text.
					const name = ((body.tools ?? []) as { function: { name: string } }[])
						.map((t) => t.function.name)
						.find((n) => n.startsWith("extract"));
					return new Response(
						JSON.stringify({
							id: "c1",
							object: "chat.completion",
							created: 0,
							model: "gpt-test",
							choices: [
								{
									index: 0,
									message: {
										role: "assistant",
										content: name ? null : JSON.stringify(assessment),
										...(name && {
											tool_calls: [
												{
													id: "call_1",
													type: "function",
													function: {
														name,
														arguments: JSON.stringify(assessment),
													},
												},
											],
										}),
									},
									finish_reason: name ? "tool_calls" : "stop",
								},
							],
							usage: {
								prompt_tokens: 10,
								completion_tokens: 5,
								total_tokens: 15,
							},
						}),
						{ headers: { "content-type": "application/json" } },
					);
				},
			},
		});
		const saved = { harness: config.harness, webSearch: config.webSearch };
		Object.assign(config, { harness, webSearch: undefined });
		try {
			const r = await triage(
				"Fix the typo on the login page",
				mkdtempSync(join(tmpdir(), "agent-")),
				chat,
			);
			assert.equal(r.assessment.packages[0].id, "typo");
		} finally {
			Object.assign(config, saved);
		}
		assert.ok(bodies.length);
		for (const b of bodies) {
			assert.equal(b.response_format, undefined);
			assert.ok(
				b.tool_choice && b.tool_choice !== "auto",
				JSON.stringify(b.tool_choice),
			);
		}
	});
