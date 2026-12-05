import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MODEL_ID } from "./model";
import { NAME } from "./name";

export const CONFIG_FILE = `${NAME}.config.json`;

const model = z
	.string()
	.regex(
		MODEL_ID,
		"must be provider:model-name, e.g. anthropic:claude-fable-5-2",
	);
const modelId = (fallback: string) => model.default(fallback);
const harness = z.enum(["deepagents", "model"]);
const maxUses = z.number().int().min(1).max(10);

// Every setting a developer can change, read from the environment. .env.example documents each one.
const Env = z.object({
	ORCA_AGENT_MODEL: modelId("anthropic:claude-fable-5-2"),
	ORCA_HARNESS: harness.default("deepagents"),
	ORCA_TRACE_FILE: z.string().optional(),
	// The repository a ticket lands in. The CLI runs from inside it, so the git root of the working directory is the default.
	ORCA_REPO: z.string().optional(),
	ORCA_MODEL_LIGHT: modelId("anthropic:claude-haiku-5-5"),
	ORCA_MODEL_STANDARD: modelId("anthropic:claude-sonnet-5-5"),
	ORCA_MODEL_STRONG: modelId("anthropic:claude-opus-5-5"),
	ORCA_MODEL_FRONTIER: modelId("anthropic:claude-fable-5-2"),
	ORCA_WEB_SEARCH: z.enum(["true", "false"]).default("true"),
	ORCA_WEB_SEARCH_MAX_USES: z.coerce.number().pipe(maxUses).default(3),
});

export const ENV_KEYS = Object.keys(Env.shape);

const Tracing = z
	.strictObject({
		enabled: z.boolean(),
		exporter: z.enum(["otlp", "file"]).default("otlp"),
		file: z.string().min(1).optional(),
	})
	.refine((t) => t.exporter !== "file" || t.file, {
		message: "the file exporter needs tracing.file",
		path: ["file"],
	});

// The team settings committed in orca.config.json. Unknown keys are refused, so no key or token can be committed in it.
const TeamConfig = z.strictObject({
	$schema: z.string().optional(),
	providers: z
		.array(z.enum(["anthropic", "openai", "openai-compatible"]))
		.optional(),
	triageModel: model.optional(),
	harness: harness.optional(),
	tiers: z
		.strictObject({
			light: model.optional(),
			standard: model.optional(),
			strong: model.optional(),
			frontier: model.optional(),
		})
		.optional(),
	webSearch: z
		.strictObject({
			enabled: z.boolean().optional(),
			maxUses: maxUses.optional(),
		})
		.optional(),
	// The OTLP endpoint is personal and stays in .env; the file only says whether the team traces, and how.
	tracing: Tracing.optional(),
});
export type TeamConfig = z.input<typeof TeamConfig>;

export const teamConfigJsonSchema = () =>
	`${JSON.stringify(z.toJSONSchema(TeamConfig, { io: "input" }), null, 2)}\n`;

export function repoRoot(
	env: Record<string, string | undefined>,
	cwd = process.cwd(),
) {
	if (env.ORCA_REPO) return env.ORCA_REPO;
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return cwd;
	}
}

export function readTeamConfig(repo: string): TeamConfig {
	const path = join(repo, CONFIG_FILE);
	if (!existsSync(path)) return {};
	try {
		return TeamConfig.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch (e) {
		const why =
			e instanceof z.ZodError
				? z.prettifyError(e)
				: e instanceof Error
					? e.message
					: e;
		throw new Error(`${path}: ${why}`);
	}
}

// Each team setting the file sets, with the variable that overrides it, as the string that variable would hold.
const fileSettings = (f: TeamConfig) => {
	const tracing = f.tracing && Tracing.parse(f.tracing);
	const rows: [string, string, unknown][] = [
		["ORCA_AGENT_MODEL", "triageModel", f.triageModel],
		["ORCA_HARNESS", "harness", f.harness],
		["ORCA_MODEL_LIGHT", "tiers.light", f.tiers?.light],
		["ORCA_MODEL_STANDARD", "tiers.standard", f.tiers?.standard],
		["ORCA_MODEL_STRONG", "tiers.strong", f.tiers?.strong],
		["ORCA_MODEL_FRONTIER", "tiers.frontier", f.tiers?.frontier],
		["ORCA_WEB_SEARCH", "webSearch.enabled", f.webSearch?.enabled],
		["ORCA_WEB_SEARCH_MAX_USES", "webSearch.maxUses", f.webSearch?.maxUses],
		[
			"ORCA_TRACE_FILE",
			"tracing.file",
			tracing?.enabled && tracing.exporter === "file"
				? tracing.file
				: undefined,
		],
	];
	return rows
		.filter(([, , v]) => v !== undefined)
		.map(([k, key, v]) => [k, key, String(v)] as const);
};

// Precedence per setting: the environment, then orca.config.json, then the built-in default.
export function readConfig(
	env: Record<string, string | undefined>,
	file: TeamConfig = {},
	repo = repoRoot(env),
) {
	// A variable left empty, as in a fresh copy of .env.example, counts as not set.
	const set = Object.fromEntries(
		ENV_KEYS.flatMap((k) => (env[k] ? [[k, env[k]]] : [])),
	);
	const fromFile = fileSettings(file);
	const notices = fromFile
		.filter(([k, , v]) => set[k] !== undefined && set[k] !== v)
		.map(
			([k, key, v]) =>
				`note  ${k} from your environment overrides ${key} in ${CONFIG_FILE} (${set[k]} instead of ${v}).`,
		);
	const e = Env.parse({
		...Object.fromEntries(fromFile.map(([k, , v]) => [k, v])),
		...set,
	});
	if (
		file.tracing?.enabled &&
		!e.ORCA_TRACE_FILE &&
		!env.OTEL_EXPORTER_OTLP_ENDPOINT &&
		!env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
	)
		notices.push(
			`warning  Tracing is on but no endpoint is set. Traces are dropped until OTEL_EXPORTER_OTLP_ENDPOINT is set in .env, or tracing.file is set in ${CONFIG_FILE}.`,
		);
	return {
		agentModel: e.ORCA_AGENT_MODEL,
		harness: e.ORCA_HARNESS,
		traceFile: e.ORCA_TRACE_FILE,
		repo,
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
		notices,
	};
}

const repo = repoRoot(process.env);
export const config = readConfig(process.env, readTeamConfig(repo), repo);
// Printed when the module loads, so once per process and before any other output.
for (const n of config.notices) console.error(n);
