import { applyRuleset } from "#/lib/agent";
import { type Assessment, parseSetup, SETUP_SCHEMA } from "#/lib/setup";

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
	{ risk = 2, clarity = 4, tiers = models } = {},
) => {
	const assessment: Assessment = {
		risk: { score: risk, reason: "r" },
		clarity: { score: clarity, reason: "c" },
		sensitive: [],
		packages,
	};
	return parseSetup({
		schema: SETUP_SCHEMA,
		ruleset: "5",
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
