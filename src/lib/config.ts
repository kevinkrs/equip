import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { MODEL_ID } from "./model";
import { NAME } from "./name";

export const CONFIG_FILE = `${NAME}.config.json`;

// The personal env file: keys, endpoints and EQUIP_* overrides. The CLI's shebang turns off Bun's .env
// autoload, so a .env in the repo equip runs in is never read.
export const USER_ENV = "~/.equip/.env";
export const userEnvPath = (home: string) => join(home, ".equip", ".env");

// Adds an env file's values to env, except where env already has a non-empty value.
export function addEnv(env: Record<string, string | undefined>, text: string) {
	for (const [k, v] of Object.entries(parseEnv(text))) if (!env[k]) env[k] = v;
}

// Adds the file's values to env; the process environment wins. Returns the error to print, if any.
// A file others can read is not loaded; init, which repairs its mode, passes loose to go on without it.
// A command that needs no key passes optional: a file it may not read (as in a sandbox) gives a note instead.
export function loadUserEnv(
	env: Record<string, string | undefined>,
	home: string,
	loose = false,
	optional = false,
) {
	const path = userEnvPath(home);
	try {
		const stat = statSync(path);
		if (stat.isDirectory())
			return `${USER_ENV} is a folder: Equip reads it as a file. Move it away, then put your settings in a file there.`;
		if (stat.mode & 0o077)
			return loose
				? undefined
				: `${USER_ENV} must be private: run chmod 600 ${USER_ENV} (or equip init)`;
		addEnv(env, readFileSync(path, "utf8"));
	} catch (e) {
		// No file, or ~/.equip is not a folder: nothing to load.
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		if (optional && (code === "EPERM" || code === "EACCES"))
			return `note  Could not read ${USER_ENV} (${code}): going on without it, so its EQUIP_* settings (models, EQUIP_REPO) don't apply to this run.`;
		return `Could not read ${USER_ENV}: ${code ?? (e as Error).message}`;
	}
}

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
	// Unset, the triage runs on the standard tier's model.
	EQUIP_AGENT_MODEL: model.optional(),
	EQUIP_HARNESS: harness.default("deepagents"),
	EQUIP_TRACE_FILE: z.string().optional(),
	// The repository a ticket lands in. The CLI runs from inside it, so the git root of the working directory is the default.
	EQUIP_REPO: z.string().optional(),
	EQUIP_MODEL_LIGHT: modelId("anthropic:claude-haiku-5-5"),
	EQUIP_MODEL_STANDARD: modelId("anthropic:claude-sonnet-5-5"),
	EQUIP_MODEL_STRONG: modelId("anthropic:claude-opus-5-5"),
	EQUIP_MODEL_FRONTIER: modelId("anthropic:claude-fable-5-2"),
	EQUIP_WEB_SEARCH: z.enum(["true", "false"]).default("false"),
	EQUIP_WEB_SEARCH_MAX_USES: z.coerce.number().pipe(maxUses).default(3),
});

export const ENV_KEYS = Object.keys(Env.shape);

const Tracing = z
	.strictObject({
		enabled: z.boolean(),
		exporter: z.enum(["otlp", "file"]).default("otlp"),
		file: z.string().min(1).optional(),
	})
	.refine((t) => (t.exporter === "file") === !!t.file, {
		message:
			"tracing.file is needed with the file exporter, and only read with it",
		path: ["file"],
	});

// The team settings committed in equip.config.json. Unknown keys are refused, so no key or token can be committed in it.
export const TeamConfig = z.strictObject({
	$schema: z.string().optional(),
	providers: z
		.array(z.enum(["anthropic", "openai", "openai-compatible"]))
		.min(1)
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
	// The OTLP endpoint is personal and stays in ~/.equip/.env; the file only says whether the team traces, and how.
	tracing: Tracing.optional(),
});
export type TeamConfig = z.output<typeof TeamConfig>;

export const teamConfigJsonSchema = () =>
	`${JSON.stringify(z.toJSONSchema(TeamConfig, { io: "input" }), null, 2)}\n`;

// The base URL LangChain's openai provider uses: OPENAI_API_BASE first, then OPENAI_BASE_URL.
export const openaiBase = (env: Record<string, string | undefined>) =>
	(env.OPENAI_API_BASE || env.OPENAI_BASE_URL)?.trim() || undefined;

export function repoRoot(
	env: Record<string, string | undefined>,
	cwd = process.cwd(),
) {
	if (env.EQUIP_REPO) return env.EQUIP_REPO;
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

// A team trace file is relative to the repo root, so every member writes to the same place.
export function readTeamConfig(repo: string): TeamConfig {
	const path = join(repo, CONFIG_FILE);
	if (!existsSync(path)) return {};
	try {
		const c = TeamConfig.parse(JSON.parse(readFileSync(path, "utf8")));
		if (c.tracing?.file) c.tracing.file = resolve(repo, c.tracing.file);
		return c;
	} catch (e) {
		const why =
			e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message;
		throw new Error(`${path}: ${why}`);
	}
}

// Each team setting by its path in the file, with the variable that overrides it.
const SETTINGS = [
	["EQUIP_AGENT_MODEL", "triageModel"],
	["EQUIP_HARNESS", "harness"],
	["EQUIP_MODEL_LIGHT", "tiers.light"],
	["EQUIP_MODEL_STANDARD", "tiers.standard"],
	["EQUIP_MODEL_STRONG", "tiers.strong"],
	["EQUIP_MODEL_FRONTIER", "tiers.frontier"],
	["EQUIP_WEB_SEARCH", "webSearch.enabled"],
	["EQUIP_WEB_SEARCH_MAX_USES", "webSearch.maxUses"],
	["EQUIP_TRACE_FILE", "tracing.file"],
] as const;
const at = (file: TeamConfig, path: string) =>
	path
		.split(".")
		.reduce<unknown>(
			(o, k) => (o as Record<string, unknown> | undefined)?.[k],
			file,
		);

// Precedence per setting: the environment, then equip.config.json, then the built-in default.
export function readConfig(
	env: Record<string, string | undefined>,
	file: TeamConfig = {},
) {
	const notices: string[] = [];
	// A variable left empty, as in a fresh copy of .env.example, counts as not set.
	const set: Record<string, string | undefined> = Object.fromEntries(
		ENV_KEYS.flatMap((k) => (env[k] ? [[k, env[k]]] : [])),
	);

	// With a tracing block, the team decides which exporters run; a personal setting it turns off is noted and dropped.
	const t = file.tracing;
	const why =
		t &&
		(t.enabled
			? `tracing.exporter is ${t.exporter}`
			: "tracing.enabled is false");
	const ignore = (k: string) =>
		notices.push(
			`note  ${k} from your environment is ignored: ${why} in ${CONFIG_FILE}.`,
		);
	const endpoint = [
		"OTEL_EXPORTER_OTLP_ENDPOINT",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	].find((k) => env[k]);
	const otlpOn = !t || (t.enabled && t.exporter === "otlp");
	const fileOn = !t || (t.enabled && t.exporter === "file");
	if (endpoint && !otlpOn) ignore(endpoint);
	if (set.EQUIP_TRACE_FILE && !fileOn) {
		ignore("EQUIP_TRACE_FILE");
		delete set.EQUIP_TRACE_FILE;
	}

	const fromFile = SETTINGS.flatMap(([k, path]) => {
		const v = at(file, path);
		return v === undefined || (k === "EQUIP_TRACE_FILE" && !fileOn)
			? []
			: [[k, path, String(v)] as const];
	});
	notices.unshift(
		...fromFile
			.filter(([k, , v]) => set[k] !== undefined && set[k] !== v)
			.map(
				([k, path, v]) =>
					`note  ${k} from your environment overrides ${path} in ${CONFIG_FILE} (${set[k]} instead of ${v}).`,
			),
	);
	for (const old of ["TRIAGE_", "ORCA_"])
		if (Object.keys(env).some((k) => k.startsWith(old) && env[k]))
			notices.push(
				`warning  ${old}* is no longer read; rename to EQUIP_* (see .env.example).`,
			);
	if (t?.enabled && t.exporter === "otlp" && !endpoint)
		notices.push(
			`warning  Tracing is on but no endpoint is set. Traces are dropped until OTEL_EXPORTER_OTLP_ENDPOINT is set in ~/.equip/.env, or set tracing.exporter to file with tracing.file in ${CONFIG_FILE}.`,
		);

	const e = Env.parse({
		...Object.fromEntries(fromFile.map(([k, , v]) => [k, v])),
		...set,
	});
	const agentModel = e.EQUIP_AGENT_MODEL ?? e.EQUIP_MODEL_STANDARD;
	const models = {
		light: e.EQUIP_MODEL_LIGHT,
		standard: e.EQUIP_MODEL_STANDARD,
		strong: e.EQUIP_MODEL_STRONG,
		frontier: e.EQUIP_MODEL_FRONTIER,
	};

	// The team's providers are a guardrail, like a no-cloud data policy, so they bind a personal env override too.
	const providers = file.providers;
	if (providers) {
		const say = (why: string) => new Error(`${CONFIG_FILE}: ${why}`);
		// An OpenAI-compatible endpoint is LangChain's openai provider with a base URL; without one, openai: goes to api.openai.com.
		// LangChain reads OPENAI_API_BASE first, then OPENAI_BASE_URL.
		if (
			providers.includes("openai-compatible") &&
			!providers.includes("openai") &&
			[agentModel, ...Object.values(models)].some((id) =>
				id.startsWith("openai:"),
			) &&
			!openaiBase(env)
		)
			throw say(
				"providers lists openai-compatible but not openai, so OPENAI_BASE_URL must be set",
			);
		const allowed = providers.map((p) =>
			p === "openai-compatible" ? "openai" : p,
		);
		// An unset triage model is the standard tier's, which is checked on its own row.
		for (const [k, path] of SETTINGS.filter(([k]) => k.includes("MODEL"))) {
			const id = e[k] as string | undefined;
			if (id === undefined || allowed.some((p) => id.startsWith(`${p}:`)))
				continue;
			const from = set[k]
				? k
				: at(file, path) !== undefined
					? path
					: `${path} (default)`;
			throw say(
				`providers lists only ${providers.join(", ")}, but ${from} is ${id}`,
			);
		}
	}

	return {
		agentModel,
		harness: e.EQUIP_HARNESS,
		traceFile: e.EQUIP_TRACE_FILE,
		otlp: otlpOn && !!endpoint,
		models,
		// The search is Anthropic's hosted tool, run by the deep agent, so it needs both.
		webSearch:
			e.EQUIP_WEB_SEARCH === "true" &&
			e.EQUIP_HARNESS === "deepagents" &&
			agentModel.startsWith("anthropic:")
				? { maxUses: e.EQUIP_WEB_SEARCH_MAX_USES }
				: undefined,
		notices,
	};
}
