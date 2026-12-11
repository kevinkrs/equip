import { z } from "zod";
import { MODEL_ID } from "./model";

// Built twice: the model's structured output is strict, a reader keeps fields a newer writer adds.
const assessment = (object: typeof z.object) => {
	const signal = object({
		score: z.number().int().min(1).max(5),
		reason: z.string().describe("One sentence, citing the ticket."),
	});
	return object({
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
				object({
					id: z
						.string()
						.describe("Short kebab-case id, unique in this ticket."),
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
						.describe(
							"Estimated number of files this package changes or adds.",
						),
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
};
export const Assessment = assessment(z.object);
// Typed as the strict one: readers only rely on the known fields.
const OpenAssessment = assessment(z.looseObject as typeof z.object);
export type Assessment = z.infer<typeof Assessment>;

// Rules pick a tier; the configuration says which model that is, so a team on another provider, or a mix, only changes settings.
export const Tier = z.enum(["light", "standard", "strong", "frontier"]);
export type Tier = z.infer<typeof Tier>;

// Ids become file names and Agent(...) entries in the executor.
export const AGENT_ID = /^[a-z0-9-]+$/;

const agent = {
	id: z
		.string()
		.regex(AGENT_ID)
		.describe("Unique in the setup: the stage and a number, e.g. work-2."),
	rule: z.string().describe("The ruleset rule that placed this agent."),
	role: z.string(),
	tier: Tier,
	model: z
		.string()
		.regex(MODEL_ID)
		.describe("The resolved model, as provider:model-name."),
	title: z.string().optional(),
	does: z.string(),
	because: z.string(),
	packages: z.array(z.string()).describe("Ids of assessment packages."),
};
// The type without the loose index signature, so code that builds agents is checked field by field.
export type Agent = z.infer<z.ZodObject<typeof agent>>;

// What the triage hands to the executor. Readers ignore unknown fields; see the versioning rule in ARCHITECTURE.md.
export const SETUP_SCHEMA = "equip.setup/1.0";
const SUPPORTED_SCHEMA = /^equip\.setup\/1\.\d+$/;
export const Setup = z
	.looseObject({
		schema: z.string().regex(SUPPORTED_SCHEMA),
		ruleset: z.string(),
		ticket: z.looseObject({
			source: z
				.string()
				.describe("Where the ticket came from, e.g. text or asana."),
			id: z.string().optional(),
			url: z.string().optional(),
			title: z.string(),
			text: z.string(),
		}),
		project: z.looseObject({
			name: z.string(),
			profileHash: z
				.string()
				.describe(
					"sha256 of the stored project profile file, .equip/profile.json.",
				),
		}),
		assessment: OpenAssessment,
		hardness: z.looseObject({
			score: z.number().int().min(1).max(5),
			label: z.string(),
			drivenBy: z.array(z.string()),
			lighter: z
				.array(
					z.looseObject({
						driver: z.enum([
							"risk",
							"clarity",
							"hardest package",
							"work packages",
						]),
						now: z.number(),
						target: z.number(),
					}),
				)
				.describe(
					"Each driver at the score, with the value that drops it one level. Hardness falls only when every one reaches its target.",
				),
		}),
		setup: z.looseObject({
			pattern: z.enum(["solo", "pipeline", "parallel"]),
			summary: z.string(),
			waves: z.number().int().min(1),
			steps: z.array(
				z.looseObject({
					stage: z.string(),
					label: z.string(),
					agents: z.array(z.looseObject(agent)),
				}),
			),
		}),
		decisions: z.array(
			z.looseObject({
				rule: z.string(),
				decision: z.string(),
				because: z.string(),
				lighterIf: z.string().optional(),
			}),
		),
		lighterIf: z
			.array(z.string())
			.describe("The distinct lighterIf hints of the decisions, in order."),
		triage: z.looseObject({
			model: z.string(),
			harness: z.string(),
			inputTokens: z.number(),
			outputTokens: z.number(),
			seconds: z.number(),
			traceId: z.string().optional(),
		}),
	})
	.superRefine((s, ctx) => {
		const packages = new Set(s.assessment.packages.map((p) => p.id));
		const ids = new Set<string>();
		for (const a of s.setup.steps.flatMap((step) => step.agents)) {
			if (ids.has(a.id))
				ctx.addIssue({ code: "custom", message: `duplicate agent id ${a.id}` });
			ids.add(a.id);
			for (const p of a.packages)
				if (!packages.has(p))
					ctx.addIssue({
						code: "custom",
						message: `agent ${a.id} references unknown package ${p}`,
					});
		}
	});
export type Setup = z.infer<typeof Setup>;

// A newer minor version only adds optional fields, so it is read; another major version is refused.
export function parseSetup(data: unknown): Setup {
	const schema = (data as { schema?: unknown } | null)?.schema;
	if (typeof schema !== "string" || !SUPPORTED_SCHEMA.test(schema))
		throw new Error(
			`Unsupported setup schema ${JSON.stringify(schema)}: this version reads equip.setup/1.x only`,
		);
	return Setup.parse(data);
}

export const setupJsonSchema = () =>
	`${JSON.stringify(z.toJSONSchema(Setup, { io: "input" }), null, 2)}\n`;
