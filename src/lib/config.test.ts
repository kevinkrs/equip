import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	addEnv,
	ENV_KEYS,
	loadUserEnv,
	readConfig,
	readTeamConfig,
	repoRoot,
	teamConfigJsonSchema,
	userEnvPath,
} from "./config";

test("defaults apply when nothing, or only empty values, are set", () => {
	const c = readConfig({ EQUIP_MODEL_LIGHT: "", EQUIP_AGENT_MODEL: "" });
	assert.equal(c.agentModel, "anthropic:claude-sonnet-5-5");
	assert.deepEqual(c.models, {
		light: "anthropic:claude-haiku-5-5",
		standard: "anthropic:claude-sonnet-5-5",
		strong: "anthropic:claude-opus-5-5",
		frontier: "anthropic:claude-fable-5-2",
	});
	// Off by default, so the defaults are what the benchmark measures.
	assert.equal(c.webSearch, undefined);
	assert.deepEqual(readConfig({ EQUIP_WEB_SEARCH: "true" }).webSearch, {
		maxUses: 3,
	});
});

test("tiers, search and the agent model can be overridden", () => {
	const c = readConfig({
		EQUIP_AGENT_MODEL: "openai:gpt-5",
		EQUIP_MODEL_LIGHT: "google-genai:gemini-flash",
		EQUIP_WEB_SEARCH_MAX_USES: "5",
	});
	assert.equal(c.models.light, "google-genai:gemini-flash");
	assert.equal(c.models.strong, "anthropic:claude-opus-5-5");
	assert.equal(c.webSearch, undefined);
	assert.equal(readConfig({ EQUIP_WEB_SEARCH: "false" }).webSearch, undefined);
	assert.deepEqual(
		readConfig({ EQUIP_WEB_SEARCH: "true", EQUIP_WEB_SEARCH_MAX_USES: "5" })
			.webSearch,
		{
			maxUses: 5,
		},
	);
});

test("a malformed setting stops the app with its name", () => {
	assert.throws(
		() => readConfig({ EQUIP_AGENT_MODEL: "sonnet" }),
		/EQUIP_AGENT_MODEL/,
	);
	assert.throws(
		() => readConfig({ EQUIP_MODEL_LIGHT: "haiku" }),
		/EQUIP_MODEL_LIGHT/,
	);
	assert.throws(
		() => readConfig({ EQUIP_MODEL_FRONTIER: "fable" }),
		/EQUIP_MODEL_FRONTIER/,
	);
	assert.throws(
		() => readConfig({ EQUIP_WEB_SEARCH_MAX_USES: "0" }),
		/EQUIP_WEB_SEARCH_MAX_USES/,
	);
});

test("the plain model harness has no web search", () => {
	const c = readConfig({
		EQUIP_HARNESS: "model",
		EQUIP_TRACE_FILE: "t.jsonl",
	});
	assert.deepEqual(
		[c.harness, c.webSearch, c.traceFile],
		["model", undefined, "t.jsonl"],
	);
	assert.equal(readConfig({}).harness, "deepagents");
	assert.throws(() => readConfig({ EQUIP_HARNESS: "crew" }), /EQUIP_HARNESS/);
});

test("provider names with hyphens and model names with colons are accepted", () => {
	for (const model of ["google-genai:gemini-flash", "ollama:qwen3.8:27b-mlx"])
		assert.equal(readConfig({ EQUIP_AGENT_MODEL: model }).agentModel, model);
});

test("every setting is documented in .env.example", () => {
	const example = readFileSync(
		new URL("../../.env.example", import.meta.url),
		"utf8",
	);
	for (const k of ENV_KEYS) assert.match(example, new RegExp(`^${k}=`, "m"));
});

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "config-")));
const teamFile = (body: unknown) => {
	const root = dir();
	writeFileSync(join(root, "equip.config.json"), JSON.stringify(body));
	return root;
};

test("the team file sets what the env leaves unset", () => {
	const root = teamFile({
		providers: ["openai", "anthropic"],
		triageModel: "openai:gpt-5",
		harness: "model",
		tiers: { light: "openai:gpt-5-mini" },
		webSearch: { enabled: false },
		tracing: { enabled: true, exporter: "file", file: "t.jsonl" },
	});
	const file = readTeamConfig(root);
	const c = readConfig({ EQUIP_MODEL_STRONG: "openai:o5" }, file);
	assert.equal(c.agentModel, "openai:gpt-5");
	assert.equal(c.harness, "model");
	assert.equal(c.models.light, "openai:gpt-5-mini");
	assert.equal(c.models.strong, "openai:o5");
	assert.equal(c.models.frontier, "anthropic:claude-fable-5-2");
	assert.equal(c.traceFile, join(root, "t.jsonl"));
	assert.deepEqual(c.notices, []);
});

test("an env value that differs from the team file prints one note per setting", () => {
	const file = {
		triageModel: "anthropic:claude-fable-5-2",
		tiers: { strong: "anthropic:claude-opus-5-5" },
		webSearch: { maxUses: 2 },
	};
	const c = readConfig(
		{
			EQUIP_AGENT_MODEL: "anthropic:claude-sonnet-5-5",
			EQUIP_MODEL_STRONG: "anthropic:claude-opus-5-5",
			EQUIP_WEB_SEARCH_MAX_USES: "4",
		},
		file,
	);
	assert.equal(c.agentModel, "anthropic:claude-sonnet-5-5");
	assert.deepEqual(c.notices, [
		"note  EQUIP_AGENT_MODEL from your environment overrides triageModel in equip.config.json (anthropic:claude-sonnet-5-5 instead of anthropic:claude-fable-5-2).",
		"note  EQUIP_WEB_SEARCH_MAX_USES from your environment overrides webSearch.maxUses in equip.config.json (4 instead of 2).",
	]);
});

test("the team file refuses unknown keys, so a key cannot be committed in it", () => {
	for (const body of [
		{ anthropicApiKey: "sk-ant-x" },
		{ tiers: { light: "anthropic:claude-haiku-5-5", apiKey: "sk-x" } },
		{ tracing: { enabled: true, headers: "Authorization=Bearer x" } },
	])
		assert.throws(
			() => readTeamConfig(teamFile(body)),
			/equip\.config\.json.*(anthropicApiKey|apiKey|headers)/s,
		);
});

test("a malformed team file names the file and the setting", () => {
	assert.throws(
		() => readTeamConfig(teamFile({ triageModel: "sonnet" })),
		/equip\.config\.json.*triageModel/s,
	);
	assert.throws(
		() =>
			readTeamConfig(
				teamFile({ tracing: { enabled: true, exporter: "file" } }),
			),
		/equip\.config\.json.*tracing/s,
	);
	const root = dir();
	writeFileSync(join(root, "equip.config.json"), "{ not json");
	assert.throws(() => readTeamConfig(root), /equip\.config\.json/);
	assert.deepEqual(readTeamConfig(dir()), {});
});

test("tracing on without an endpoint warns once and stays off", () => {
	const file = { tracing: { enabled: true, exporter: "otlp" as const } };
	assert.deepEqual(readConfig({}, file).notices, [
		"warning  Tracing is on but no endpoint is set. Traces are dropped until OTEL_EXPORTER_OTLP_ENDPOINT is set in ~/.equip/.env, or set tracing.exporter to file with tracing.file in equip.config.json.",
	]);
	assert.deepEqual(
		readConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:6006" }, file)
			.notices,
		[],
	);
	assert.deepEqual(
		readConfig({}, { tracing: { enabled: false, exporter: "otlp" } }).notices,
		[],
	);
});

test("the committed JSON Schema of the team file matches the zod source; run bun run schema", () => {
	const committed = readFileSync(
		new URL("../../schema/equip-config-1.json", import.meta.url),
		"utf8",
	);
	assert.equal(committed, teamConfigJsonSchema());
});

test("the repo is EQUIP_REPO, else the git root of the working directory, else the working directory", () => {
	const root = dir();
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "packages/web"), { recursive: true });
	assert.equal(repoRoot({}, join(root, "packages/web")), root);
	assert.equal(repoRoot({ EQUIP_REPO: "/elsewhere" }, root), "/elsewhere");
	const plain = dir();
	assert.equal(repoRoot({}, plain), plain);
});

test("an old TRIAGE_ variable warns once that it is no longer read", () => {
	assert.deepEqual(
		readConfig({
			TRIAGE_AGENT_MODEL: "openai:qwen3.8:27b-mlx",
			TRIAGE_HARNESS: "model",
		}).notices,
		[
			"warning  TRIAGE_* is no longer read; rename to EQUIP_* (see .env.example).",
		],
	);
});

test("an old ORCA_ variable warns once that it is no longer read", () => {
	assert.deepEqual(
		readConfig({ ORCA_AGENT_MODEL: "anthropic:x", ORCA_HARNESS: "model" })
			.notices,
		[
			"warning  ORCA_* is no longer read; rename to EQUIP_* (see .env.example).",
		],
	);
});

test("the triage model defaults to the standard tier's model", () => {
	const fromEnv = readConfig({ EQUIP_MODEL_STANDARD: "openai:gpt-5" });
	assert.equal(fromEnv.agentModel, "openai:gpt-5");
	assert.equal(fromEnv.webSearch, undefined);
	assert.equal(
		readConfig({}, { tiers: { standard: "openai:gpt-5" } }).agentModel,
		"openai:gpt-5",
	);
	assert.equal(
		readConfig({}, { tiers: { frontier: "openai:o5-pro" } }).agentModel,
		"anthropic:claude-sonnet-5-5",
	);
	assert.equal(
		readConfig(
			{},
			{ triageModel: "openai:o5", tiers: { standard: "openai:gpt-5" } },
		).agentModel,
		"openai:o5",
	);
});

const openaiTiers = {
	light: "openai:gpt-5-mini",
	standard: "openai:gpt-5",
	strong: "openai:o5",
	frontier: "openai:o5-pro",
};

test("a model whose provider is not in providers is refused, naming where it came from", () => {
	assert.throws(
		() =>
			readConfig(
				{},
				{
					providers: ["openai"],
					tiers: { ...openaiTiers, strong: "anthropic:claude-opus-5-5" },
				},
			),
		/providers lists only openai, but tiers\.strong is anthropic:claude-opus-5-5$/,
	);
});

test("providers also refuses a personal env override, naming the variable", () => {
	assert.throws(
		() =>
			readConfig(
				{ EQUIP_AGENT_MODEL: "anthropic:claude-fable-5-2" },
				{ providers: ["openai"], tiers: openaiTiers },
			),
		/providers lists only openai, but EQUIP_AGENT_MODEL is anthropic:claude-fable-5-2$/,
	);
});

test("providers refuses a built-in default the file leaves in place, marked as the default", () => {
	const { standard: _, ...rest } = openaiTiers;
	assert.throws(
		() => readConfig({}, { providers: ["openai"], tiers: rest }),
		/providers lists only openai, but tiers\.standard \(default\) is anthropic:claude-sonnet-5-5$/,
	);
});

test("openai-compatible without openai needs OPENAI_BASE_URL, so tickets never reach api.openai.com", () => {
	const file = {
		providers: ["openai-compatible" as const],
		tiers: openaiTiers,
	};
	assert.throws(() => readConfig({}, file), /OPENAI_BASE_URL/);
	assert.equal(
		readConfig({ OPENAI_BASE_URL: "http://localhost:11434/v1" }, file)
			.agentModel,
		"openai:gpt-5",
	);
	assert.equal(
		readConfig({}, { ...file, providers: ["openai", "openai-compatible"] })
			.agentModel,
		"openai:gpt-5",
	);
	assert.throws(
		() => readConfig({ OPENAI_BASE_URL: "  " }, file),
		/OPENAI_BASE_URL/,
	);
	assert.equal(
		readConfig({ OPENAI_API_BASE: "http://localhost:1234/v1" }, file)
			.agentModel,
		"openai:gpt-5",
	);
});

test("the base URL guard spares a member whose models are all on other listed providers", () => {
	assert.equal(
		readConfig({}, { providers: ["anthropic", "openai-compatible"] })
			.agentModel,
		"anthropic:claude-sonnet-5-5",
	);
});

test("an empty providers list is refused", () => {
	assert.throws(
		() => readTeamConfig(teamFile({ providers: [] })),
		/equip\.config\.json.*providers/s,
	);
});

const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:6006" };

test("without a tracing block the env decides, as before", () => {
	const c = readConfig({ ...endpoint, EQUIP_TRACE_FILE: "t.jsonl" });
	assert.deepEqual([c.otlp, c.traceFile, c.notices], [true, "t.jsonl", []]);
	assert.equal(readConfig({}).otlp, false);
});

test("tracing off in the team file turns off a personal endpoint and trace file, with a note each", () => {
	const c = readConfig(
		{ ...endpoint, EQUIP_TRACE_FILE: "t.jsonl" },
		{ tracing: { enabled: false, exporter: "otlp" } },
	);
	assert.deepEqual([c.otlp, c.traceFile], [false, undefined]);
	assert.deepEqual(c.notices, [
		"note  OTEL_EXPORTER_OTLP_ENDPOINT from your environment is ignored: tracing.enabled is false in equip.config.json.",
		"note  EQUIP_TRACE_FILE from your environment is ignored: tracing.enabled is false in equip.config.json.",
	]);
});

test("the file exporter turns off OTLP, and the otlp exporter turns off the trace file", () => {
	const file = readConfig(endpoint, {
		tracing: { enabled: true, exporter: "file", file: "/r/t.jsonl" },
	});
	assert.deepEqual([file.otlp, file.traceFile], [false, "/r/t.jsonl"]);
	assert.deepEqual(file.notices, [
		"note  OTEL_EXPORTER_OTLP_ENDPOINT from your environment is ignored: tracing.exporter is file in equip.config.json.",
	]);
	const otlp = readConfig(
		{
			OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://x",
			EQUIP_TRACE_FILE: "t.jsonl",
		},
		{ tracing: { enabled: true, exporter: "otlp" } },
	);
	assert.deepEqual([otlp.otlp, otlp.traceFile], [true, undefined]);
	assert.deepEqual(otlp.notices, [
		"note  EQUIP_TRACE_FILE from your environment is ignored: tracing.exporter is otlp in equip.config.json.",
	]);
});

test("a team trace file resolves against the repo root, an env one against the working directory", () => {
	const root = teamFile({
		tracing: { enabled: true, exporter: "file", file: "traces/t.jsonl" },
	});
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "packages/web"), { recursive: true });
	const file = readTeamConfig(repoRoot({}, join(root, "packages/web")));
	assert.equal(readConfig({}, file).traceFile, join(root, "traces/t.jsonl"));
	const mine = readConfig({ EQUIP_TRACE_FILE: "mine.jsonl" }, file);
	assert.equal(mine.traceFile, "mine.jsonl");
	assert.deepEqual(mine.notices, [
		`note  EQUIP_TRACE_FILE from your environment overrides tracing.file in equip.config.json (mine.jsonl instead of ${join(root, "traces/t.jsonl")}).`,
	]);
});

test("~/.equip/.env loads KEY=VALUE lines under the process environment, only while private", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	const env: Record<string, string | undefined> = { KEEP: "shell" };
	assert.equal(loadUserEnv(env, home), undefined);
	assert.deepEqual(env, { KEEP: "shell" });
	// ~/.equip as a file, not a folder, has no env file either.
	writeFileSync(join(home, ".equip"), "");
	assert.equal(loadUserEnv(env, home), undefined);
	rmSync(join(home, ".equip"));
	mkdirSync(join(home, ".equip"));
	const file = userEnvPath(home);
	writeFileSync(
		file,
		"# a comment\n\nA=1\nB=\"two words\"\nC='$A'\nD=$A\nKEEP=file\n",
		{ mode: 0o644 },
	);
	chmodSync(file, 0o644);
	assert.equal(
		loadUserEnv(env, home),
		"~/.equip/.env must be private: run chmod 600 ~/.equip/.env (or equip init)",
	);
	// init goes on without it, and repairs the mode itself.
	assert.equal(loadUserEnv(env, home, true), undefined);
	assert.deepEqual(env, { KEEP: "shell" });
	chmodSync(file, 0o600);
	assert.equal(loadUserEnv(env, home), undefined);
	assert.deepEqual(env, {
		KEEP: "shell",
		A: "1",
		B: "two words",
		C: "$A",
		D: "$A",
	});
});

test("an unreadable ~/.equip/.env is an error, or a note for a command that passes optional", () => {
	const home = mkdtempSync(join(tmpdir(), "home-"));
	mkdirSync(join(home, ".equip"));
	writeFileSync(userEnvPath(home), "A=1\n");
	chmodSync(userEnvPath(home), 0o000);
	const env: Record<string, string | undefined> = {};
	assert.match(
		loadUserEnv(env, home) ?? "",
		/^Could not read ~\/\.equip\/\.env: (EPERM|EACCES)$/,
	);
	assert.match(
		loadUserEnv(env, home, false, true) ?? "",
		/^note {2}Could not read ~\/\.equip\/\.env \((EPERM|EACCES)\): going on without it, so its EQUIP_\* settings \(models, EQUIP_REPO\) don't apply to this run\.$/,
	);
	assert.deepEqual(env, {});
});

test("an env file fills empty and unset variables, keeps set ones, and drops an export prefix", () => {
	const env: Record<string, string | undefined> = { SET: "shell", EMPTY: "" };
	addEnv(env, 'SET=file\nEMPTY=file\nexport NEW=1\n  export Q="a b"\n');
	assert.deepEqual(env, { SET: "shell", EMPTY: "file", NEW: "1", Q: "a b" });
});
