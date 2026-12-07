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
	humanHours?: number,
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
	packages: packages.map(
		([id, area, complexity, dependsOn = [], humanHours = 1]) => ({
			id,
			name: id,
			area,
			complexity,
			reason: "",
			dependsOn,
			files: 1,
			paths: [],
			humanHours,
		}),
	),
});
const stages = (plan: ReturnType<typeof applyRuleset>) =>
	plan.setup.steps.map(
		(s) =>
			`${s.stage}:${s.agents.map((x) => x.model.replace("anthropic:claude-", "")).join("+")}`,
	);
const rules = (plan: ReturnType<typeof applyRuleset>) =>
	plan.decisions.map((d) => d.rule);

const stepOf = (plan: ReturnType<typeof applyRuleset>, stage: string) =>
	plan.setup.steps.find((s) => s.stage === stage)?.agents[0];
const worker = (plan: ReturnType<typeof applyRuleset>) => stepOf(plan, "work");

test("a trivial ticket is one haiku worker that runs the checks, with no review", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]));
	assert.equal(plan.setup.pattern, "solo");
	assert.deepEqual(stages(plan), ["work:haiku-5-5"]);
	assert.deepEqual([plan.hardness.score, plan.hardness.label], [1, "trivial"]);
	assert.deepEqual(rules(plan), ["P1-solo", "S1-light-worker"]);
	assert.equal(
		worker(plan)?.does,
		"typo (frontend), then runs typecheck, lint and the tests of the touched files, and adds tests for new behaviour",
	);
	assert.equal(plan.setup.summary, "1 claude-haiku-5-5 worker");
});

test("risk 3 with a complexity-3 package is one sonnet worker and nothing else", () => {
	const plan = applyRuleset(a(3, 3, [["x", "backend", 3]]));
	assert.deepEqual(stages(plan), ["work:sonnet-5-5"]);
	assert.deepEqual(rules(plan), ["P1-solo", "S2-standard-worker"]);
	assert.deepEqual(
		plan.decisions[1].lighterIf,
		"risk 2 or lower with every package at complexity 2 or lower uses the light tier",
	);
});

test("the light tier needs both risk and every package at 2 or lower", () => {
	assert.deepEqual(stages(applyRuleset(a(2, 4, [["x", "backend", 2]]))), [
		"work:haiku-5-5",
	]);
	assert.deepEqual(stages(applyRuleset(a(3, 4, [["x", "backend", 1]]))), [
		"work:sonnet-5-5",
	]);
});

test("risk 2 with a complexity-3 package needs the standard tier", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["db", "data", 2],
			["api", "backend", 3, ["db"]],
			["ui", "frontend", 2, ["api"]],
		]),
	);
	assert.equal(plan.setup.pattern, "pipeline");
	assert.deepEqual(stages(plan), ["work:sonnet-5-5"]);
	assert.deepEqual(worker(plan)?.packages, ["db", "api", "ui"]);
	assert.equal(
		worker(plan)?.because,
		"risk is 2/5 and the hardest package is 3/5",
	);
});

test("independent packages go to one worker in dependency order", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["ui", "frontend", 2, ["csv"]],
			["button", "frontend", 2],
			["csv", "backend", 1],
		]),
	);
	assert.equal(plan.setup.pattern, "pipeline");
	assert.deepEqual(stages(plan), ["work:haiku-5-5"]);
	assert.deepEqual(worker(plan)?.packages, ["button", "csv", "ui"]);
	assert.equal(worker(plan)?.title, "3 packages in order");
	assert.deepEqual(rules(plan), ["P2-pipeline", "S1-light-worker"]);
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

test("risk 4 adds one sonnet review", () => {
	const plan = applyRuleset(a(4, 5, [["x", "backend", 1]]));
	assert.deepEqual(stages(plan), ["work:sonnet-5-5", "review:sonnet-5-5"]);
	assert.deepEqual(rules(plan), [
		"P1-solo",
		"S2-standard-worker",
		"V2-single-review",
	]);
	assert.equal(
		plan.setup.summary,
		"1 claude-sonnet-5-5 worker, one claude-sonnet-5-5 review",
	);
});

test("money on a risk-4 ticket adds a security check to the one reviewer", () => {
	const plan = applyRuleset(
		a(4, 5, [["pay", "backend", 2]], ["money", "production_data"]),
	);
	const review = plan.setup.steps.find((s) => s.stage === "review");
	assert.equal(review?.agents.length, 1);
	assert.equal(
		review?.agents[0].does,
		"reviews the result once, with a security and data-handling check because a mistake could damage money",
	);
	assert.match(
		plan.setup.summary,
		/one claude-sonnet-5-5 review with a security check$/,
	);
});

test("risk 5 gets an opus review loop, and clarity 2 a clarifier first", () => {
	const plan = applyRuleset(
		a(5, 2, [
			["stripe", "third_party", 4],
			["state", "backend", 5, ["stripe"]],
			["admin", "frontend", 2],
		]),
	);
	assert.deepEqual(stages(plan), [
		"clarify:sonnet-5-5",
		"work:sonnet-5-5",
		"review:opus-5-5",
	]);
	assert.deepEqual(rules(plan), [
		"P2-pipeline",
		"C1-clarify-first",
		"S2-standard-worker",
		"V1-review-loop",
	]);
	assert.equal(plan.hardness.label, "very hard");
	assert.equal(
		plan.setup.summary,
		"clarify first, 1 claude-sonnet-5-5 worker, claude-opus-5-5 review loop",
	);
});

test("another provider's models replace single tiers", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]), {
		light: "google-genai:gemini-flash",
		standard: "anthropic:claude-sonnet-5-5",
		strong: "openai:gpt-5",
		frontier: "anthropic:claude-fable-5-2",
	});
	assert.deepEqual(stages(plan), ["work:google-genai:gemini-flash"]);
	assert.equal(plan.setup.summary, "1 gemini-flash worker");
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
		a(4, 4, [
			["a", "backend", 1],
			["b", "frontend", 3],
			["c", "backend", 1, ["a"]],
		]),
	);
	const agents = plan.setup.steps.flatMap((s) => s.agents);
	assert.deepEqual(
		agents.map((x) => `${x.id} ${x.rule} ${x.packages.join(",")}`),
		["work-1 S2-standard-worker a,b,c", "review-1 V2-single-review "],
	);
	for (const x of agents)
		assert.ok(
			plan.decisions.some((d) => d.rule === x.rule),
			x.id,
		);
});

// Ruleset v7: the complex branch. P's last slot is the package's humanHours.
const triggers: [string, Assessment, boolean][] = [
	[
		"29.5 h across 2 areas is simple",
		a(2, 4, [
			["a", "backend", 3, [], 15],
			["b", "data", 3, [], 14.5],
		]),
		false,
	],
	[
		"30 h across 2 areas is complex",
		a(2, 4, [
			["a", "backend", 3, [], 15],
			["b", "data", 3, [], 15],
		]),
		true,
	],
	[
		"30 h in 1 area is simple",
		a(2, 4, [
			["a", "backend", 3, [], 15],
			["b", "backend", 3, [], 15],
		]),
		false,
	],
	[
		"complexity 4, money and risk 4 is complex",
		a(4, 4, [["pay", "backend", 4]], ["money"]),
		true,
	],
	[
		"complexity 4, auth and risk 4 is complex",
		a(4, 4, [["pay", "backend", 4]], ["auth"]),
		true,
	],
	[
		"K-risk at risk 3 is simple",
		a(3, 4, [["pay", "backend", 4]], ["money"]),
		false,
	],
	[
		"K-risk with personal_data instead of money is simple",
		a(4, 4, [["pay", "backend", 4]], ["personal_data"]),
		false,
	],
	[
		"K-risk at complexity 3 is simple",
		a(4, 4, [["pay", "backend", 3]], ["money"]),
		false,
	],
];
for (const [name, input, complex] of triggers)
	test(`v7 trigger: ${name}`, () => {
		const plan = applyRuleset(input);
		assert.equal(rules(plan).includes("K-complex"), complex);
		assert.equal(plan.setup.summary.startsWith("complex ticket"), complex);
	});

test("the complex decision names the numbers of each trigger that holds", () => {
	const both = applyRuleset(
		a(
			4,
			4,
			[
				["pay", "backend", 4, [], 20],
				["ui", "frontend", 2, [], 10],
			],
			["money"],
		),
	).decisions.find((d) => d.rule === "K-complex");
	assert.equal(
		both?.because,
		"the packages add up to 30 h across 2 areas, and a package is complexity 4/5 at risk 4/5 and a mistake could damage money",
	);
	assert.match(both?.lighterIf ?? "", /under 30 h/);
	const size = applyRuleset(
		a(2, 4, [
			["a", "backend", 3, [], 15],
			["b", "data", 3, [], 15],
		]),
	).decisions.find((d) => d.rule === "K-complex");
	assert.equal(size?.because, "the packages add up to 30 h across 2 areas");
});

test("a complex ticket runs clarify, design, work, review, design review, each new step a strong reviewer on its packages", () => {
	const plan = applyRuleset(
		a(
			5,
			2,
			[
				["api", "backend", 4, [], 10],
				["ui", "frontend", 3, ["api"], 8],
			],
			["money"],
		),
	);
	assert.deepEqual(
		plan.setup.steps.map((s) => `${s.stage} ${s.label}`),
		[
			"clarify Clarify",
			"design Design",
			"work Work",
			"review Review",
			"design-review Design review",
		],
	);
	assert.deepEqual(rules(plan), [
		"P2-pipeline",
		"K-complex",
		"C1-clarify-first",
		"K1-design-stop",
		"S2-standard-worker",
		"K4-strong-review",
		"K3-design-review",
	]);
	assert.deepEqual(
		plan.setup.steps
			.flatMap((s) => s.agents)
			.map(
				(x) => `${x.id} ${x.role} ${x.tier} ${x.model} ${x.packages.join(",")}`,
			),
		[
			"clarify-1 clarifier standard anthropic:claude-sonnet-5-5 ",
			"design-1 reviewer strong anthropic:claude-opus-5-5 api",
			"work-1 worker standard anthropic:claude-sonnet-5-5 api,ui",
			"review-1 reviewer strong anthropic:claude-opus-5-5 api,ui",
			"design-review-1 reviewer strong anthropic:claude-opus-5-5 ui",
		],
	);
	assert.equal(
		plan.setup.summary,
		"complex ticket, clarify first, claude-opus-5-5 design stop, 1 claude-sonnet-5-5 worker, claude-opus-5-5 review of 2 packages with a security check, claude-opus-5-5 design review",
	);
	assert.match(stepOf(plan, "review")?.does ?? "", /security/);
});

test("K1 adds the design stop only when money or auth is flagged, for the complexity-4 packages", () => {
	const big: P[] = [
		["api", "backend", 4, [], 20],
		["db", "data", 2, [], 10],
	];
	assert.equal(stepOf(applyRuleset(a(2, 4, big)), "design"), undefined);
	assert.equal(
		stepOf(applyRuleset(a(2, 4, big, ["personal_data"])), "design"),
		undefined,
	);
	for (const flag of ["money", "auth"] as const)
		assert.deepEqual(
			stepOf(applyRuleset(a(2, 4, big, [flag])), "design")?.packages,
			["api"],
		);
	// Money on a complex ticket without a complexity-4 package leaves nothing to design.
	const flat: P[] = [
		["api", "backend", 3, [], 20],
		["db", "data", 2, [], 10],
	];
	assert.equal(
		stepOf(applyRuleset(a(2, 4, flat, ["money"])), "design"),
		undefined,
	);
});

test("K4 reviews the complexity-4 packages, or all of them on money, auth or personal data, but not production data", () => {
	const big: P[] = [
		["api", "backend", 4, [], 20],
		["db", "data", 2, [], 10],
	];
	const review = (s: Assessment["sensitive"]) => {
		const agent = stepOf(applyRuleset(a(2, 4, big, s)), "review");
		return [agent?.rule, agent?.packages];
	};
	assert.deepEqual(review([]), ["K4-strong-review", ["api"]]);
	assert.deepEqual(review(["production_data"]), ["K4-strong-review", ["api"]]);
	for (const flag of ["money", "auth", "personal_data"] as const)
		assert.deepEqual(review([flag]), ["K4-strong-review", ["api", "db"]]);
});

test("K4 falls back to v6's review rule when no package qualifies", () => {
	const small: P[] = [
		["api", "backend", 3, [], 20],
		["db", "data", 2, [], 10],
	];
	const risk4 = applyRuleset(a(4, 4, small));
	assert.equal(stepOf(risk4, "review")?.rule, "V2-single-review");
	assert.match(risk4.setup.summary, /one claude-sonnet-5-5 review$/);
	assert.equal(
		stepOf(applyRuleset(a(5, 4, small)), "review")?.rule,
		"V1-review-loop",
	);
	assert.equal(stepOf(applyRuleset(a(3, 4, small)), "review"), undefined);
});

test("K3 reviews the design of the frontend packages only", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["api", "backend", 3, [], 10],
			["form", "frontend", 2, [], 10],
			["list", "frontend", 2, [], 10],
		]),
	);
	assert.deepEqual(stepOf(plan, "design-review")?.packages, ["form", "list"]);
	const backend: P[] = [
		["api", "backend", 3, [], 8],
		["db", "data", 3, [], 8],
	];
	assert.equal(
		stepOf(applyRuleset(a(2, 4, backend)), "design-review"),
		undefined,
	);
	// A simple ticket with a frontend package gets no design review.
	assert.equal(
		stepOf(
			applyRuleset(a(2, 4, [["ui", "frontend", 2, [], 4]])),
			"design-review",
		),
		undefined,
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
		"risk 2 or lower with every package at complexity 2 or lower uses the light tier",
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
