import { appendFile } from "node:fs/promises";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";
import { tools as anthropicTools, ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { createDeepAgent } from "deepagents";
import { initChatModel, providerStrategy, toolStrategy } from "langchain";
import { z } from "zod";
import { taskGid, taskUrl, ticketText } from "./asana";
import { modelName } from "./model";
import { loadProfile, profileText } from "./profile";
import { config } from "./settings";
import {
	type Agent,
	Assessment,
	SETUP_SCHEMA,
	Setup,
	type Tier,
} from "./setup";
import { OtelCallbackHandler, span } from "./tracing";

type Package = Assessment["packages"][number];
// An agent before it is numbered; reviewers of a complex ticket name packages too.
type Draft = Omit<Agent, "id" | "packages"> & { packages?: string[] };

// Packages whose dependencies are done form a wave; the worker does the waves in order.
function wavesOf(packages: Package[]): Package[][] {
	const ids = new Set(packages.map((p) => p.id));
	const done = new Set<string>();
	const waves: Package[][] = [];
	let rest = packages;
	while (rest.length) {
		let ready = rest.filter((p) =>
			p.dependsOn.every((d) => done.has(d) || !ids.has(d)),
		);
		// A dependency cycle cannot be ordered: what is left runs together.
		if (!ready.length) ready = rest;
		waves.push(ready);
		for (const p of ready) done.add(p.id);
		rest = rest.filter((p) => !ready.includes(p));
	}
	return waves;
}

// The model only assesses. The setup comes from these rules, so it can never deviate from them,
// and every decision records the rule, its reason and what would make the setup lighter.
export const RULESET_VERSION = "7";
export function applyRuleset(
	{ risk, clarity, sensitive, packages }: Assessment,
	models: Record<Tier, string> = config.models,
) {
	const on = (tier: Tier) => ({ tier, model: models[tier] });
	const decisions: {
		rule: string;
		decision: string;
		because: string;
		lighterIf?: string;
	}[] = [];
	const decide = (
		rule: string,
		decision: string,
		because: string,
		lighterIf?: string,
	) => {
		decisions.push({ rule, decision, because, lighterIf });
		return { rule, because };
	};
	const steps: { stage: string; label: string; agents: Draft[] }[] = [];

	const waves = wavesOf(packages);
	const hardest = Math.max(...packages.map((p) => p.complexity));
	const pattern: "solo" | "pipeline" =
		packages.length === 1 ? "solo" : "pipeline";
	if (pattern === "solo")
		decide(
			"P1-solo",
			"One agent does the work",
			"the ticket is one work package",
		);
	else
		decide(
			"P2-pipeline",
			"One agent works through the packages in order",
			"one agent keeps the context across the packages",
		);

	// v7: a big or risky ticket gets a design stop, a strong review and a design review; any other keeps v6's setup.
	const hours = packages.reduce((n, p) => n + p.humanHours, 0);
	const areas = new Set(packages.map((p) => p.area)).size;
	const moneyOrAuth = sensitive.filter((x) => x === "money" || x === "auth");
	const bySize = hours >= 16 && areas >= 2;
	const byRisk = hardest >= 4 && moneyOrAuth.length > 0 && risk.score >= 4;
	const complex = bySize || byRisk;
	const strong = modelName(models.strong);
	const names = (ps: Package[]) => ps.map((p) => p.name).join(", ");
	const hard = packages.filter((p) => p.complexity >= 4);
	if (complex)
		decide(
			"K-complex",
			"Treat it as a complex ticket",
			[
				bySize &&
					`the packages add up to ${+hours.toFixed(2)} h across ${areas} areas`,
				byRisk &&
					`a package is complexity ${hardest}/5 at risk ${risk.score}/5 and a mistake could damage ${moneyOrAuth.join(", ")}`,
			]
				.filter(Boolean)
				.join(", and "),
			"under 16 h or one area, and no complexity-4 package on money or auth at risk 4+, keeps the simple setup",
		);

	if (clarity.score <= 2)
		steps.push({
			stage: "clarify",
			label: "Clarify",
			agents: [
				{
					role: "clarifier",
					...on("standard"),
					does: "asks the ticket author the open questions and waits for the answers",
					...decide(
						"C1-clarify-first",
						"Clarify before anything is built",
						`clarity is ${clarity.score}/5: ${clarity.reason}`,
						"acceptance criteria in the ticket (clarity 3+) remove this step",
					),
				},
			],
		});

	// A reviewer-role agent has read-only tools, so the design step can't change code.
	const design = complex && moneyOrAuth.length ? hard : [];
	if (design.length)
		steps.push({
			stage: "design",
			label: "Design",
			agents: [
				{
					role: "reviewer",
					...on("strong"),
					title: "Design stop",
					does: `writes a design for ${names(design)} and changes nothing; the session shows it and waits for your OK, then the design goes to the worker`,
					...decide(
						"K1-design-stop",
						`${strong} writes a design you approve before the work starts`,
						`${names(design)} ${design.length > 1 ? "are" : "is"} complexity 4 or higher and a mistake could damage ${moneyOrAuth.join(", ")}`,
						"no complexity-4 package on money or auth drops the design stop",
					),
					packages: design.map((p) => p.id),
				},
			],
		});

	// The worker runs the checks and writes the tests itself; there is no separate tester.
	const light = risk.score <= 2 && hardest <= 2;
	const work = on(light ? "light" : "standard");
	const ordered = waves.flat();
	const because = `risk is ${risk.score}/5 and ${packages.length > 1 ? `the hardest package is ${hardest}/5` : `complexity ${hardest}/5: ${packages[0].reason}`}`;
	steps.push({
		stage: "work",
		label: "Work",
		agents: [
			{
				role: "worker",
				...work,
				title:
					packages.length > 1
						? `${packages.length} packages in order`
						: packages[0].name,
				does: `${ordered.map((p) => `${p.name} (${p.area.replace("_", " ")})`).join(", then ")}, then runs typecheck, lint and the tests of the touched files, and adds tests for new behaviour`,
				...decide(
					light ? "S1-light-worker" : "S2-standard-worker",
					`${modelName(work.model)} does the work`,
					because,
					light
						? undefined
						: "risk 2 or lower with every package at complexity 2 or lower uses the light tier",
				),
				packages: ordered.map((p) => p.id),
			},
		],
	});

	// Sensitive data does not add an agent: the reviewer of a risky ticket also checks it.
	const exposed = sensitive.filter((x) => x !== "production_data");
	const security = exposed.length
		? `, with a security and data-handling check because a mistake could damage ${exposed.join(", ").replaceAll("_", " ")}`
		: "";
	const review = !complex ? [] : exposed.length ? packages : hard;
	if (review.length)
		steps.push({
			stage: "review",
			label: "Review",
			agents: [
				{
					role: "reviewer",
					...on("strong"),
					title: "Strong review",
					does: `reviews the diff of ${names(review)}, sends findings back and reviews again, at most 2 rounds${security}`,
					...decide(
						"K4-strong-review",
						`${strong} reviews the complex ticket`,
						exposed.length
							? `a mistake could damage ${exposed.join(", ").replaceAll("_", " ")}, so every package is reviewed`
							: `${names(review)} ${review.length > 1 ? "are" : "is"} complexity 4 or higher`,
						"no complexity-4 package and no money, auth or personal data falls back to the risk-based review",
					),
					packages: review.map((p) => p.id),
				},
			],
		});
	else if (risk.score >= 4)
		steps.push({
			stage: "review",
			label: "Review",
			agents: [
				risk.score >= 5
					? {
							role: "reviewer",
							...on("strong"),
							title: "Review loop",
							does: `reviews, sends findings back, reviews again until clean${security}`,
							...decide(
								"V1-review-loop",
								`${modelName(models.strong)} reviews in a loop`,
								`risk is ${risk.score}/5: ${risk.reason}`,
								"risk 4 needs one review only",
							),
						}
					: {
							role: "reviewer",
							...on("standard"),
							title: "One review",
							does: `reviews the result once${security}`,
							...decide(
								"V2-single-review",
								`${modelName(models.standard)} reviews once`,
								`risk is ${risk.score}/5: ${risk.reason}`,
								"risk 3 or lower needs no review",
							),
						},
			],
		});

	const ui = complex ? packages.filter((p) => p.area === "frontend") : [];
	if (ui.length)
		steps.push({
			stage: "design-review",
			label: "Design review",
			agents: [
				{
					role: "reviewer",
					...on("strong"),
					title: "Design review",
					does: `reviews the UI changes of ${names(ui)}, with the impeccable skill if the session has it, and sends findings back with the review's`,
					...decide(
						"K3-design-review",
						`${strong} reviews the UI changes`,
						`${names(ui)} ${ui.length > 1 ? "change" : "changes"} the frontend`,
						"no frontend package drops the design review",
					),
					packages: ui.map((p) => p.id),
				},
			],
		});

	const summary = [
		complex && "complex ticket",
		steps.some((s) => s.stage === "clarify") && "clarify first",
		design.length && `${strong} design stop`,
		`1 ${modelName(work.model)} worker`,
		review.length
			? `${strong} review of ${review.length} package${review.length > 1 ? "s" : ""}${exposed.length ? " with a security check" : ""}`
			: risk.score >= 4 &&
				`${risk.score >= 5 ? `${modelName(models.strong)} review loop` : `one ${modelName(models.standard)} review`}${exposed.length ? " with a security check" : ""}`,
		ui.length && `${strong} design review`,
	]
		.filter(Boolean)
		.join(", ");

	// Hardness is the worst of the four drivers, so one hard aspect is enough to make a problem hard.
	// target is the value that drops a driver one level.
	const count = Math.min(5, packages.length);
	const drivers = [
		{
			driver: "risk",
			label: `risk ${risk.score}/5`,
			level: risk.score,
			now: risk.score,
			target: risk.score - 1,
		},
		{
			driver: "clarity",
			label: `clarity ${clarity.score}/5`,
			level: 6 - clarity.score,
			now: clarity.score,
			target: clarity.score + 1,
		},
		{
			driver: "hardest package",
			label: `hardest package ${hardest}/5`,
			level: hardest,
			now: hardest,
			target: hardest - 1,
		},
		{
			driver: "work packages",
			label: `${packages.length} work package${packages.length > 1 ? "s" : ""}`,
			level: count,
			now: packages.length,
			target: count - 1,
		},
	];
	const score = Math.max(...drivers.map((d) => d.level));
	const top = drivers.filter((d) => d.level === score);

	// Ids number each stage's agents in order: work-1, work-2 and so on.
	const seen: Record<string, number> = {};
	const numbered = steps.map((s) => ({
		...s,
		agents: s.agents.map((a): Agent => {
			seen[s.stage] = (seen[s.stage] ?? 0) + 1;
			return { id: `${s.stage}-${seen[s.stage]}`, packages: [], ...a };
		}),
	}));

	return {
		hardness: {
			score,
			label: ["trivial", "easy", "moderate", "hard", "very hard"][score - 1],
			drivenBy: top.map((d) => d.label),
			// Trivial is the lowest level, so nothing can make it lighter.
			lighter:
				score > 1
					? top.map(({ driver, now, target }) => ({ driver, now, target }))
					: [],
		},
		setup: { pattern, summary, waves: waves.length, steps: numbered },
		decisions,
		lighterIf: [
			...new Set(decisions.flatMap((d) => (d.lighterIf ? [d.lighterIf] : []))),
		],
	};
}

// The rubric ruleset v6 was measured with; the /orca session's instructions share it.
export const RUBRIC =
	"score its risk and clarity, name what a mistake could damage, and split it into work packages with their dependencies. Only mark a dependency when a package truly cannot start before another is finished.";
const SYSTEM = `You triage software tickets for the project described in the project profile. From the ticket text and the profile, ${RUBRIC} ${config.webSearch ? "Search the web only when the ticket names a third-party system or technology whose effort you cannot judge without looking it up, and never put customer or person names into a search. Do not use any other tool. " : ""}Do not solve the ticket.`;

type Usage = {
	usage_metadata?: { input_tokens: number; output_tokens: number };
};
const tokens = (messages: Usage[]) => ({
	inputTokens: messages.reduce(
		(n, m) => n + (m.usage_metadata?.input_tokens ?? 0),
		0,
	),
	outputTokens: messages.reduce(
		(n, m) => n + (m.usage_metadata?.output_tokens ?? 0),
		0,
	),
});

/**
 * The chat model for a model id. Anthropic is built here, not through initChatModel: that imports
 * the provider package by a name known only at run time, which a compiled binary doesn't bundle.
 */
export async function chatModel(
	model: string | BaseChatModel,
): Promise<BaseChatModel> {
	if (typeof model !== "string") return model;
	if (model.startsWith("anthropic:"))
		return new ChatAnthropic({ model: model.slice("anthropic:".length) });
	return initChatModel(model);
}

// Two ways to get the assessment: the Deep Agents harness (tools, web search), or one plain call to any chat model.
async function assess(
	ticket: string,
	profile: string,
	model: string | BaseChatModel,
) {
	const content = `Project profile:\n${profile}\n\nTicket:\n${ticket}`;
	const call = { callbacks: [new OtelCallbackHandler()] };
	const chat = await chatModel(model);
	// Current Anthropic models reject a forced tool call (tool_choice any or tool) with a 400, so
	// Anthropic gets native structured output; every other provider keeps the forced tool call.
	const native = chat instanceof ChatAnthropic;
	if (config.harness === "model") {
		const out = await chat
			.withStructuredOutput(Assessment, {
				includeRaw: true,
				method: native ? "jsonSchema" : "functionCalling",
			})
			.invoke(
				[
					{ role: "system", content: SYSTEM },
					{ role: "user", content },
				],
				call,
			);
		return {
			assessment: Assessment.parse(out.parsed),
			...tokens([out.raw as Usage]),
		};
	}
	const result = await createDeepAgent({
		// An instance, so deepagents doesn't call initChatModel on a string either.
		model: chat,
		// Calls to the hosted web search show up inside the model run of the trace.
		tools: config.webSearch
			? [anthropicTools.webSearch_20250305(config.webSearch)]
			: [],
		systemPrompt: SYSTEM,
		// The strict schema form Anthropic accepts, numeric bounds moved into descriptions, as
		// ChatAnthropic's own jsonSchema method sends it.
		responseFormat: native
			? providerStrategy(
					transformJSONSchema(z.toJSONSchema(Assessment)) as Parameters<
						typeof providerStrategy
					>[0],
				)
			: toolStrategy(Assessment),
	}).invoke({ messages: [{ role: "user", content }] }, call);
	return {
		assessment: Assessment.parse(result.structuredResponse),
		...tokens(result.messages as Usage[]),
	};
}

// Where the ticket came from: the input as given, and the text the triage read.
export function ticketOf(input: string, text: string) {
	const gid = taskGid(input.trim());
	return {
		source: gid ? "asana" : "text",
		...(gid && { id: gid, url: taskUrl(gid) }),
		title: text.split("\n")[0],
		text,
	};
}

// The setup from an assessment: the ruleset decides it, whichever model or session wrote the assessment.
export const assembleSetup = (
	input: string,
	text: string,
	project: { name: string; profileHash: string },
	assessment: Assessment,
	triage: Setup["triage"],
	plan = applyRuleset(assessment),
) =>
	Setup.parse({
		schema: SETUP_SCHEMA,
		ruleset: RULESET_VERSION,
		ticket: ticketOf(input, text),
		project,
		assessment,
		...plan,
		triage,
	});

// Each step is its own span, so the trace reads: fetch_asana_ticket, load_project_profile, assess_ticket (with its model calls), apply_ruleset.
// root: the repository the ticket lands in; the triage runs from inside it. chat: a chat model instead of the configured one.
export const triage = (
	input: string,
	root: string = config.repo,
	chat: string | BaseChatModel = config.agentModel,
	// One line per step as it starts, for a person watching.
	say: (line: string) => void = () => {},
) =>
	span("triage", async (run) => {
		if (taskGid(input.trim())) say("Fetching Asana task…");
		const ticket = await span("fetch_asana_ticket", () => ticketText(input));
		say("Reading project profile…");
		const { profile, hash: profileHash } = await span(
			"load_project_profile",
			() => loadProfile(root),
		);
		const started = Date.now();
		say(
			`Assessing with ${typeof chat === "string" ? chat : "the given model"}…`,
		);
		const { assessment, inputTokens, outputTokens } = await span(
			"assess_ticket",
			() => assess(ticket, profileText(profile), chat),
		);
		say(`Applying ruleset v${RULESET_VERSION}…`);
		const plan = await span("apply_ruleset", async () =>
			applyRuleset(assessment),
		);
		const { hardness, setup } = plan;
		const model = (stage: string) =>
			setup.steps.find((s) => s.stage === stage)?.agents[0].model ?? "none";
		const workers: Record<string, number> = {};
		for (const s of setup.steps)
			if (s.stage === "work")
				for (const a of s.agents)
					workers[`workers_${a.model}`] =
						(workers[`workers_${a.model}`] ?? 0) + 1;
		const summary = {
			ruleset_version: RULESET_VERSION,
			hardness: hardness.score,
			hardness_label: hardness.label,
			pattern: setup.pattern,
			setup: setup.summary,
			rules: plan.decisions.map((d) => d.rule),
			clarify_first: model("clarify") !== "none",
			reviewers: setup.steps
				.flatMap((s) => s.agents)
				.filter((a) => a.role === "reviewer").length,
			waves: setup.waves,
			...workers,
			risk: assessment.risk.score,
			clarity: assessment.clarity.score,
			project: profile.name,
			est_files: assessment.packages.reduce((n, p) => n + p.files, 0),
			est_human_hours: assessment.packages.reduce(
				(n, p) => n + p.humanHours,
				0,
			),
		};
		run.setAttributes(
			Object.fromEntries(
				Object.entries(summary).map(([k, v]) => [`orca.${k}`, v]),
			),
		);
		const result = assembleSetup(
			input,
			ticket,
			{ name: profile.name, profileHash },
			assessment,
			// What the triage itself cost, so it can be weighed against what it saves.
			{
				model: config.agentModel,
				harness: config.harness,
				inputTokens,
				outputTokens,
				seconds: (Date.now() - started) / 1000,
				// The OTel trace id; only set when tracing is on.
				traceId: run.isRecording() ? run.spanContext().traceId : undefined,
			},
			plan,
		);
		// One JSON line per triage, for any log or tracing system to pick up.
		if (config.traceFile)
			await appendFile(
				config.traceFile,
				`${JSON.stringify({ time: new Date().toISOString(), ...result })}\n`,
			);
		return result;
	});
