import { z } from "zod";

// Every setting a developer can change, read from the environment. .env.example documents each one.
const Env = z.object({
	TRIAGE_AGENT_MODEL: z
		.string()
		.regex(
			/^[a-z0-9_-]+:.+$/,
			"must be provider:model-name, e.g. anthropic:claude-sonnet-5",
		)
		.default("anthropic:claude-sonnet-5"),
	TRIAGE_HARNESS: z.enum(["deepagents", "model"]).default("deepagents"),
	TRIAGE_TRACE_FILE: z.string().optional(),
	// The repository a ticket lands in. The CLI runs from inside it, so the working directory is the default.
	TRIAGE_REPO: z.string().optional(),
	TRIAGE_MODEL_LIGHT: z.string().default("haiku"),
	TRIAGE_MODEL_STANDARD: z.string().default("sonnet"),
	TRIAGE_MODEL_STRONG: z.string().default("opus"),
	TRIAGE_MODEL_FRONTIER: z.string().default("fable"),
	TRIAGE_WEB_SEARCH: z.enum(["true", "false"]).default("true"),
	TRIAGE_WEB_SEARCH_MAX_USES: z.coerce.number().int().min(1).max(10).default(3),
});

export function readConfig(env: Record<string, string | undefined>) {
	// A variable left empty, as in a fresh copy of .env.example, counts as not set.
	const set = Object.fromEntries(
		Object.keys(Env.shape).map((k) => [k, env[k] || undefined]),
	);
	// The setting's earlier name still works.
	set.TRIAGE_AGENT_MODEL ??= env.DEEPAGENT_MODEL || undefined;
	const e = Env.parse(set);
	return {
		agentModel: e.TRIAGE_AGENT_MODEL,
		harness: e.TRIAGE_HARNESS,
		traceFile: e.TRIAGE_TRACE_FILE,
		repo: e.TRIAGE_REPO ?? process.cwd(),
		models: {
			light: e.TRIAGE_MODEL_LIGHT,
			standard: e.TRIAGE_MODEL_STANDARD,
			strong: e.TRIAGE_MODEL_STRONG,
			frontier: e.TRIAGE_MODEL_FRONTIER,
		},
		// The search is Anthropic's hosted tool, run by the deep agent, so it needs both.
		webSearch:
			e.TRIAGE_WEB_SEARCH === "true" &&
			e.TRIAGE_HARNESS === "deepagents" &&
			e.TRIAGE_AGENT_MODEL.startsWith("anthropic:")
				? { maxUses: e.TRIAGE_WEB_SEARCH_MAX_USES }
				: undefined,
	};
}

export const config = readConfig(process.env);
