import { appendFile } from "node:fs/promises";
import { tools as anthropicTools } from "@langchain/anthropic";
import { createDeepAgent } from "deepagents";
import { initChatModel, toolStrategy } from "langchain";
import { getCurrentRunTree, traceable } from "langsmith/traceable";
import { z } from "zod";
import { ticketText } from "./asana";
import { config } from "./config";
import { modelName } from "./model";
import { loadProfile, profileText } from "./profile";

const signal = z.object({
	score: z.number().int().min(1).max(5),
	reason: z.string().describe("One sentence, citing the ticket."),
});
const Assessment = z.object({
	risk: signal.describe(
		"1 = harmless (copy, styling). 5 = shared code, auth, money, production data or hard to undo.",
	),
	clarity: signal.describe(
		"1 = vague, design decisions open. 5 = exact change and acceptance criteria are stated.",
	),
	sensitive: z
		.array(z.enum(["money", "auth", "personal_data", "production_data"]))
		.describe("What a mistake could damage. Empty when none applies."),
	packages: z
		.array(
			z.object({
				id: z.string().describe("Short kebab-case id, unique in this ticket."),
				name: z.string().describe("Short name of the work package."),
				area: z.enum(["frontend", "backend", "third_party", "data", "infra"]),
				complexity: z
					.number()
					.int()
					.min(1)
					.max(5)
					.describe("1 = mechanical edit. 5 = hard logic or many unknowns."),
				reason: z.string().describe("One sentence, citing the ticket."),
				dependsOn: z
					.array(z.string())
					.describe(
						"Ids of packages that must be finished before this one can start. Empty when it can start right away.",
					),
				// The two signals the research finds best at predicting agent success; recorded to be measured against outcomes.
				files: z
					.number()
					.int()
					.min(1)
					.describe("Estimated number of files this package changes or adds."),
				paths: z
					.array(z.string())
					.max(5)
					.describe(
						"The project areas or files this package most likely touches, taken from the project profile.",
					),
				humanHours: z
					.number()
					.positive()
					.describe(
						"Estimated hours an experienced developer of this project would need for this package.",
					),
			}),
		)
		.min(1)
		.max(8)
		.describe(
			"The pieces of work one agent could do on its own. A trivial ticket is one package.",
		),
});
export type Assessment = z.infer<typeof Assessment>;
type Package = Assessment["packages"][number];
// Rules pick a tier; the configuration says which model that is, so a team on another provider, or a mix, only changes settings.
export type Tier = "light" | "standard" | "strong" | "frontier";
type Agent = {
	id: string;
	rule: string;
	role: string;
	tier: Tier;
	model: string;
	title?: string;
	does: string;
	because: string;
	packages: string[];
};
// An agent before it is numbered; only workers have packages.
type Draft = Omit<Agent, "id" | "packages"> & { packages?: string[] };

const tierFor = (complexity: number): Tier =>
	complexity <= 2 ? "light" : complexity <= 4 ? "standard" : "strong";
const workerRule = (complexity: number) =>
	complexity <= 2
		? "S1-light-worker"
		: complexity <= 4
			? "S2-standard-worker"
			: "S3-strong-worker";

// Packages whose dependencies are done form a wave; the packages of one wave can run at the same time.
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
export const RULESET_VERSION = "5";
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
		if (!decisions.some((d) => d.rule === rule))
			decisions.push({ rule, decision, because, lighterIf });
		return { rule, because };
	};
	const steps: { stage: string; label: string; agents: Draft[] }[] = [];

	const waves = wavesOf(packages);
	const widest = Math.max(...waves.map((w) => w.length));
	const hardest = Math.max(...packages.map((p) => p.complexity));
	const areas = new Set(packages.map((p) => p.area)).size;
	const pattern: "solo" | "pipeline" | "parallel" =
		packages.length === 1 ? "solo" : widest === 1 ? "pipeline" : "parallel";
	if (pattern === "solo")
		decide(
			"P1-solo",
			"One agent does the work",
			"the ticket is one work package",
		);
	if (pattern === "pipeline")
		decide(
			"P2-pipeline",
			"One agent works through the packages in order",
			"each package depends on the one before, so nothing can run in parallel and one agent keeps the context",
		);
	if (pattern === "parallel")
		decide(
			"P3-parallel",
			"An orchestrator runs subagents in parallel",
			`up to ${widest} packages do not depend on each other and can run at the same time`,
			"packages that depend on each other are done by one agent in order",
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

	const hard = [
		risk.score >= 4 && `risk is ${risk.score}/5`,
		hardest === 5 && "a package has complexity 5/5",
		areas >= 3 &&
			hardest >= 4 &&
			`the work spans ${areas} areas with a complexity-${hardest} package`,
	].filter(Boolean);
	if (hard.length)
		steps.push({
			stage: "advise",
			label: "Advise",
			agents: [
				{
					role: "advisor",
					...on("frontier"),
					does: "sees the whole ticket, settles the architecture and critiques the plan before work starts",
					...decide(
						"A1-frontier-advisor",
						`${modelName(models.frontier)} advises on the hard decisions`,
						hard.join(", "),
						"risk 3 or lower, no complexity-5 package, and no complexity-4 work across 3 or more areas",
					),
				},
			],
		});

	const counts: Record<string, number> = {};
	const worker = (
		title: string,
		complexity: number,
		pkgs: Package[],
	): Draft => {
		const tier = tierFor(complexity);
		const model = models[tier];
		counts[model] = (counts[model] ?? 0) + 1;
		return {
			role: "worker",
			tier,
			model,
			title,
			does: pkgs
				.map((p) => `${p.name} (${p.area.replace("_", " ")})`)
				.join(", then "),
			...decide(
				workerRule(complexity),
				`${modelName(model)} does work of complexity ${tier === "light" ? "1-2" : tier === "standard" ? "3-4" : "5"}`,
				pkgs.length > 1
					? `the hardest package is complexity ${complexity}/5`
					: `complexity ${complexity}/5: ${pkgs[0].reason}`,
			),
			packages: pkgs.map((p) => p.id),
		};
	};

	if (pattern === "parallel") {
		const parallelWaves = waves.filter((w) => w.length > 1).length;
		const strong = [
			risk.score >= 4 && `risk is ${risk.score}/5`,
			widest >= 3 && `${widest} subagents run at once`,
			parallelWaves >= 2 && `${parallelWaves} waves run in parallel`,
		].filter(Boolean);
		steps.push({
			stage: "orchestrate",
			label: "Orchestrate",
			agents: [
				{
					role: "orchestrator",
					...on(strong.length ? "strong" : "standard"),
					does: "briefs the subagents wave by wave and merges their results",
					...(strong.length
						? decide(
								"O1-strong-orchestrator",
								`${modelName(models.strong)} orchestrates`,
								strong.join(", "),
								"risk 3 or lower with at most 2 subagents at once in a single wave",
							)
						: decide(
								"O2-standard-orchestrator",
								`${modelName(models.standard)} orchestrates`,
								`risk is ${risk.score}/5 and at most ${widest} subagents run at once`,
							)),
				},
			],
		});
		waves.forEach((wave, i) => {
			steps.push({
				stage: "work",
				label:
					waves.length > 1
						? `Work, wave ${i + 1} of ${waves.length}`
						: "Work, in parallel",
				agents: wave.map((p) => worker(p.name, p.complexity, [p])),
			});
		});
	} else {
		steps.push({
			stage: "work",
			label: "Work",
			agents: [
				worker(
					packages.length > 1
						? `${packages.length} packages in order`
						: packages[0].name,
					hardest,
					waves.flat(),
				),
			],
		});
	}

	// Testing is never skipped; how much of it there is depends on what could break.
	const exposed = sensitive.filter((x) => x !== "production_data");
	const testers: Draft[] = [
		risk.score <= 2 && hardest <= 2
			? {
					role: "tester",
					...on("light"),
					title: "Existing checks",
					does: "runs typecheck, lint and the tests of the touched files",
					...decide(
						"T1-existing-checks",
						"Run the existing checks only",
						`risk is ${risk.score}/5 and the hardest package is ${hardest}/5`,
					),
				}
			: {
					role: "tester",
					...on("standard"),
					title: "New tests",
					does: "writes tests for the new behaviour from the ticket, not from the code, and runs them with the existing suite",
					...decide(
						"T2-new-tests",
						"Write tests for the new behaviour",
						`risk is ${risk.score}/5 and the hardest package is ${hardest}/5`,
						"risk 2 or lower with no package above complexity 2 needs the existing checks only",
					),
				},
	];
	const journey = [
		risk.score >= 4 && `risk is ${risk.score}/5`,
		exposed.length > 0 &&
			`a mistake could damage ${exposed.join(", ").replaceAll("_", " ")}`,
	].filter(Boolean);
	if (journey.length)
		testers.push({
			role: "end-to-end tester",
			...on("standard"),
			title: "End-to-end run",
			does: "runs the user journeys through the touched flows in a browser, on desktop and mobile",
			...decide(
				"T3-end-to-end",
				"Run the journeys end to end",
				journey.join(", "),
				"risk 3 or lower and no money, auth or personal data involved",
			),
		});
	steps.push({ stage: "test", label: "Test", agents: testers });

	const reviewers: Draft[] = [
		risk.score >= 4
			? {
					role: "reviewer",
					...on("strong"),
					title: "Review loop",
					does: "reviews, sends findings back, reviews again until clean",
					...decide(
						"V1-review-loop",
						`${modelName(models.strong)} reviews in a loop`,
						`risk is ${risk.score}/5: ${risk.reason}`,
						"risk 3 or lower needs one review only",
					),
				}
			: {
					role: "reviewer",
					...on("strong"),
					title: "One review",
					does: "reviews the result once",
					...decide(
						"V2-single-review",
						`${modelName(models.strong)} reviews once`,
						`risk is ${risk.score}/5`,
					),
				},
	];
	if (exposed.length)
		reviewers.push({
			role: "security reviewer",
			...on("strong"),
			title: "Security review",
			does: "checks the change for security and data-handling flaws",
			...decide(
				"V3-security-review",
				"A separate security review",
				`a mistake could damage ${exposed.join(", ").replaceAll("_", " ")}`,
				"work that touches no money, auth or personal data",
			),
		});
	steps.push({ stage: "review", label: "Review", agents: reviewers });

	const has = (stage: string) =>
		steps.find((s) => s.stage === stage)?.agents[0];
	const orchestrator = has("orchestrate");
	const workers = Object.entries(counts)
		.filter(([, n]) => n > 0)
		.map(([m, n]) => `${n} ${modelName(m)}`)
		.join(" + ");
	const summary = [
		has("clarify") && "clarify first",
		has("advise") && `${modelName(models.frontier)} advisor`,
		orchestrator && `${modelName(orchestrator.model)} orchestrator`,
		pattern === "parallel"
			? `${workers} subagents in ${waves.length} wave${waves.length > 1 ? "s" : ""}`
			: `${workers} worker`,
		testers.length > 1
			? "tests + end-to-end run"
			: testers[0].title?.toLowerCase(),
		`${risk.score >= 4 ? `${modelName(models.strong)} review loop` : `one ${modelName(models.strong)} review`}${exposed.length ? " + security review" : ""}`,
	]
		.filter(Boolean)
		.join(", ");

	// Hardness is the worst of the four drivers, so one hard aspect is enough to make a problem hard.
	const drivers = {
		[`risk ${risk.score}/5`]: risk.score,
		[`clarity ${clarity.score}/5`]: 6 - clarity.score,
		[`hardest package ${hardest}/5`]: hardest,
		[`${packages.length} work package${packages.length > 1 ? "s" : ""}`]:
			Math.min(5, packages.length),
	};
	const score = Math.max(...Object.values(drivers));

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
			drivenBy: Object.keys(drivers).filter((k) => drivers[k] === score),
			risk,
			clarity,
		},
		setup: { pattern, summary, steps: numbered, counts, waves: waves.length },
		decisions,
	};
}

const SYSTEM = `You triage software tickets for the project described in the project profile. From the ticket text and the profile, score its risk and clarity, name what a mistake could damage, and split it into work packages with their dependencies. Only mark a dependency when a package truly cannot start before another is finished. ${config.webSearch ? "Search the web only when the ticket names a third-party system or technology whose effort you cannot judge without looking it up, and never put customer or person names into a search. Do not use any other tool. " : ""}Do not solve the ticket.`;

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

// Two ways to get the assessment: the Deep Agents harness (tools, web search), or one plain call to any chat model.
async function assess(ticket: string, profile: string) {
	const content = `Project profile:\n${profile}\n\nTicket:\n${ticket}`;
	if (config.harness === "model") {
		const model = await initChatModel(config.agentModel);
		const out = await model
			// Tool calling is the one structured-output method every provider and local server offers.
			.withStructuredOutput(Assessment, {
				includeRaw: true,
				method: "functionCalling",
			})
			.invoke(
				[
					{ role: "system", content: SYSTEM },
					{ role: "user", content },
				],
				{ runName: "assess_ticket" },
			);
		return {
			assessment: Assessment.parse(out.parsed),
			...tokens([out.raw as Usage]),
		};
	}
	const result = await createDeepAgent({
		model: config.agentModel,
		// Calls to the hosted web search show up inside the model run of the trace.
		tools: config.webSearch
			? [anthropicTools.webSearch_20250305(config.webSearch)]
			: [],
		systemPrompt: SYSTEM,
		responseFormat: toolStrategy(Assessment),
	}).invoke(
		{ messages: [{ role: "user", content }] },
		{ runName: "assess_ticket" },
	);
	return {
		assessment: Assessment.parse(result.structuredResponse),
		...tokens(result.messages as Usage[]),
	};
}

// Each step is its own named run, so the trace reads: fetch_asana_ticket, assess_ticket, apply_ruleset.
const fetchTicket = traceable(ticketText, {
	name: "fetch_asana_ticket",
	run_type: "tool",
});
const loadProfileTraced = traceable(loadProfile, {
	name: "load_project_profile",
	run_type: "tool",
});
const applyRulesetTraced = traceable(applyRuleset, {
	name: "apply_ruleset",
	run_type: "tool",
});

export const triage = traceable(
	// root: the repository the ticket lands in; the triage runs from inside it.
	async (input: string, root: string = config.repo) => {
		const ticket = await fetchTicket(input);
		const profile = await loadProfileTraced(root);
		const started = Date.now();
		const { assessment, inputTokens, outputTokens } = await assess(
			ticket,
			profileText(profile),
		);
		const plan = await applyRulesetTraced(assessment);
		const { hardness, setup } = plan;
		const model = (stage: string) =>
			setup.steps.find((s) => s.stage === stage)?.agents[0].model ?? "none";
		const run = getCurrentRunTree();
		run.metadata = {
			...run.metadata,
			ruleset_version: RULESET_VERSION,
			hardness: hardness.score,
			hardness_label: hardness.label,
			pattern: setup.pattern,
			setup: setup.summary,
			rules: plan.decisions.map((d) => d.rule),
			clarify_first: model("clarify") !== "none",
			advisor: model("advise"),
			orchestrator: model("orchestrate"),
			reviewers: setup.steps.at(-1)?.agents.length,
			waves: setup.waves,
			testers: setup.steps.find((s) => s.stage === "test")?.agents.length,
			...Object.fromEntries(
				Object.entries(setup.counts).map(([m, n]) => [`workers_${m}`, n]),
			),
			risk: assessment.risk.score,
			clarity: assessment.clarity.score,
			project: profile.name,
			est_files: assessment.packages.reduce((n, p) => n + p.files, 0),
			est_human_hours: assessment.packages.reduce(
				(n, p) => n + p.humanHours,
				0,
			),
		};
		const result = {
			ticket: ticket.split("\n")[0],
			project: profile.name,
			assessment,
			...plan,
			// What the triage itself cost, so it can be weighed against what it saves.
			triage: {
				model: config.agentModel,
				harness: config.harness,
				inputTokens,
				outputTokens,
				seconds: (Date.now() - started) / 1000,
			},
			// Only set when the run was traced to LangSmith.
			runId: run.id as string | undefined,
		};
		// One JSON line per triage, for any log or tracing system to pick up.
		if (config.traceFile)
			await appendFile(
				config.traceFile,
				`${JSON.stringify({ time: new Date().toISOString(), ...result })}\n`,
			);
		return result;
	},
	{ name: "triage" },
);
