import { z } from "zod";
import { MODEL_ID } from "./model";

const modelId = (fallback: string) =>
	z
		.string()
		.regex(
			MODEL_ID,
			"must be provider:model-name, e.g. anthropic:claude-sonnet-5",
		)
		.default(fallback);

// Every setting a developer can change, read from the environment. .env.example documents each one.
const Env = z.object({
	ORCA_AGENT_MODEL: modelId("anthropic:claude-sonnet-5"),
	ORCA_HARNESS: z.enum(["deepagents", "model"]).default("deepagents"),
	ORCA_TRACE_FILE: z.string().optional(),
	// The repository a ticket lands in. The CLI runs from inside it, so the working directory is the default.
	ORCA_REPO: z.string().optional(),
	ORCA_MODEL_LIGHT: modelId("anthropic:claude-haiku-5-5"),
	ORCA_MODEL_STANDARD: modelId("anthropic:claude-sonnet-5-5"),
	ORCA_MODEL_STRONG: modelId("anthropic:claude-opus-5-5"),
	ORCA_MODEL_FRONTIER: modelId("anthropic:claude-fable-5-2"),
	ORCA_WEB_SEARCH: z.enum(["true", "false"]).default("true"),
	ORCA_WEB_SEARCH_MAX_USES: z.coerce.number().int().min(1).max(10).default(3),
});

export const ENV_KEYS = Object.keys(Env.shape);

export function readConfig(env: Record<string, string | undefined>) {
	// A variable left empty, as in a fresh copy of .env.example, counts as not set.
	const set = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k] || undefined]));
	const e = Env.parse(set);
	return {
		agentModel: e.ORCA_AGENT_MODEL,
		harness: e.ORCA_HARNESS,
		traceFile: e.ORCA_TRACE_FILE,
		repo: e.ORCA_REPO ?? process.cwd(),
		models: {
			light: e.ORCA_MODEL_LIGHT,
			standard: e.ORCA_MODEL_STANDARD,
			strong: e.ORCA_MODEL_STRONG,
			frontier: e.ORCA_MODEL_FRONTIER,
		},
		// The search is Anthropic's hosted tool, run by the deep agent, so it needs both.
		webSearch:
			e.ORCA_WEB_SEARCH === "true" &&
			e.ORCA_HARNESS === "deepagents" &&
			e.ORCA_AGENT_MODEL.startsWith("anthropic:")
				? { maxUses: e.ORCA_WEB_SEARCH_MAX_USES }
				: undefined,
	};
}

export const config = readConfig(process.env);
