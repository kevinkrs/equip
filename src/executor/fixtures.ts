import { applyRuleset, RULESET_VERSION } from "#/lib/agent";
import {
	type Assessment,
	parseSetup,
	SETUP_SCHEMA,
	type Tier,
} from "#/lib/setup";

export const models = {
	light: "anthropic:claude-haiku-5-5",
	standard: "anthropic:claude-sonnet-5-5",
	strong: "anthropic:claude-opus-5-5",
	frontier: "anthropic:claude-fable-5-2",
};
export const pkg = (
	id: string,
	complexity: number,
	dependsOn: string[] = [],
): Assessment["packages"][number] => ({
	id,
	name: `Package ${id}`,
	area: "backend",
	complexity,
	reason: "",
	dependsOn,
	files: 1,
	paths: [`src/${id}.ts`],
	humanHours: 1,
});
export const setupOf = (
	packages: Assessment["packages"],
	{
		risk = 2,
		clarity = 4,
		tiers = models,
		sensitive = [] as Assessment["sensitive"],
	} = {},
) => {
	const assessment: Assessment = {
		risk: { score: risk, reason: "r" },
		clarity: { score: clarity, reason: "c" },
		sensitive,
		packages,
	};
	return parseSetup({
		schema: SETUP_SCHEMA,
		ruleset: RULESET_VERSION,
		ticket: { source: "text", title: "Fix pay", text: "Fix pay\n\nDetails" },
		project: { name: "shop", profileHash: "ab12" },
		assessment,
		...applyRuleset(assessment, tiers),
		triage: {
			model: "anthropic:claude-sonnet-5",
			harness: "model",
			inputTokens: 1,
			outputTokens: 1,
			seconds: 1,
		},
	});
};

// Ruleset v6 gives every package to one worker. Setups from v5 split them into an orchestrator and
// parallel waves of one worker per package, and the executor still runs those.
export const parallelOf = (
	waves: Assessment["packages"][],
	{
		orchestrator = "standard",
		...opts
	}: Parameters<typeof setupOf>[1] & { orchestrator?: Tier } = {},
) => {
	const setup = setupOf(waves.flat(), opts);
	const steps = setup.setup.steps;
	const at = steps.findIndex((s) => s.stage === "work");
	const worker = steps[at].agents[0];
	let n = 0;
	steps.splice(
		at,
		1,
		{
			stage: "orchestrate",
			label: "Orchestrate",
			agents: [
				{
					...worker,
					id: "orchestrate-1",
					role: "orchestrator",
					tier: orchestrator,
					model: (opts.tiers ?? models)[orchestrator],
					packages: [],
				},
			],
		},
		...waves.map((wave, i) => ({
			stage: "work",
			label: `Work, wave ${i + 1} of ${waves.length}`,
			agents: wave.map((p) => ({
				...worker,
				id: `work-${++n}`,
				title: p.name,
				packages: [p.id],
			})),
		})),
	);
	setup.setup.pattern = "parallel";
	setup.setup.waves = waves.length;
	return setup;
};
