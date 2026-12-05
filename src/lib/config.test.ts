import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ENV_KEYS,
	readConfig,
	readTeamConfig,
	repoRoot,
	teamConfigJsonSchema,
} from "./config";
import { NAME } from "./name";

test("defaults apply when nothing, or only empty values, are set", () => {
	const c = readConfig({ ORCA_MODEL_LIGHT: "", ORCA_AGENT_MODEL: "" });
	assert.equal(c.agentModel, "anthropic:claude-fable-5-2");
	assert.deepEqual(c.models, {
		light: "anthropic:claude-haiku-5-5",
		standard: "anthropic:claude-sonnet-5-5",
		strong: "anthropic:claude-opus-5-5",
		frontier: "anthropic:claude-fable-5-2",
	});
	assert.deepEqual(c.webSearch, { maxUses: 3 });
});

test("tiers, search and the agent model can be overridden", () => {
	const c = readConfig({
		ORCA_AGENT_MODEL: "openai:gpt-5",
		ORCA_MODEL_LIGHT: "google-genai:gemini-flash",
		ORCA_WEB_SEARCH_MAX_USES: "5",
	});
	assert.equal(c.models.light, "google-genai:gemini-flash");
	assert.equal(c.models.strong, "anthropic:claude-opus-5-5");
	assert.equal(c.webSearch, undefined);
	assert.equal(readConfig({ ORCA_WEB_SEARCH: "false" }).webSearch, undefined);
	assert.deepEqual(readConfig({ ORCA_WEB_SEARCH_MAX_USES: "5" }).webSearch, {
		maxUses: 5,
	});
});

test("a malformed setting stops the app with its name", () => {
	assert.throws(
		() => readConfig({ ORCA_AGENT_MODEL: "sonnet" }),
		/ORCA_AGENT_MODEL/,
	);
	assert.throws(
		() => readConfig({ ORCA_MODEL_LIGHT: "haiku" }),
		/ORCA_MODEL_LIGHT/,
	);
	assert.throws(
		() => readConfig({ ORCA_MODEL_FRONTIER: "fable" }),
		/ORCA_MODEL_FRONTIER/,
	);
	assert.throws(
		() => readConfig({ ORCA_WEB_SEARCH_MAX_USES: "0" }),
		/ORCA_WEB_SEARCH_MAX_USES/,
	);
});

test("the plain model harness has no web search", () => {
	const c = readConfig({
		ORCA_HARNESS: "model",
		ORCA_TRACE_FILE: "t.jsonl",
	});
	assert.deepEqual(
		[c.harness, c.webSearch, c.traceFile],
		["model", undefined, "t.jsonl"],
	);
	assert.equal(readConfig({}).harness, "deepagents");
	assert.throws(() => readConfig({ ORCA_HARNESS: "crew" }), /ORCA_HARNESS/);
});

test("provider names with hyphens and model names with colons are accepted", () => {
	for (const model of ["google-genai:gemini-flash", "ollama:qwen3.8:27b-mlx"])
		assert.equal(readConfig({ ORCA_AGENT_MODEL: model }).agentModel, model);
});

test("every setting is named after the product and documented in .env.example", () => {
	const example = readFileSync(
		new URL("../../.env.example", import.meta.url),
		"utf8",
	);
	for (const k of ENV_KEYS) {
		assert.ok(k.startsWith(`${NAME.toUpperCase()}_`), k);
		assert.match(example, new RegExp(`^${k}=`, "m"));
	}
});

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "config-")));
const teamFile = (body: unknown) => {
	const root = dir();
	writeFileSync(join(root, "orca.config.json"), JSON.stringify(body));
	return root;
};

test("the team file sets what the env leaves unset", () => {
	const file = readTeamConfig(
		teamFile({
			providers: ["openai"],
			triageModel: "openai:gpt-5",
			harness: "model",
			tiers: { light: "openai:gpt-5-mini" },
			webSearch: { enabled: false },
			tracing: { enabled: true, exporter: "file", file: "t.jsonl" },
		}),
	);
	const c = readConfig({ ORCA_MODEL_STRONG: "openai:o5" }, file);
	assert.equal(c.agentModel, "openai:gpt-5");
	assert.equal(c.harness, "model");
	assert.equal(c.models.light, "openai:gpt-5-mini");
	assert.equal(c.models.strong, "openai:o5");
	assert.equal(c.models.frontier, "anthropic:claude-fable-5-2");
	assert.equal(c.traceFile, "t.jsonl");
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
			ORCA_AGENT_MODEL: "anthropic:claude-sonnet-5-5",
			ORCA_MODEL_STRONG: "anthropic:claude-opus-5-5",
			ORCA_WEB_SEARCH_MAX_USES: "4",
		},
		file,
	);
	assert.equal(c.agentModel, "anthropic:claude-sonnet-5-5");
	assert.deepEqual(c.notices, [
		"note  ORCA_AGENT_MODEL from your environment overrides triageModel in orca.config.json (anthropic:claude-sonnet-5-5 instead of anthropic:claude-fable-5-2).",
		"note  ORCA_WEB_SEARCH_MAX_USES from your environment overrides webSearch.maxUses in orca.config.json (4 instead of 2).",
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
			/orca\.config\.json.*(anthropicApiKey|apiKey|headers)/s,
		);
});

test("a malformed team file names the file and the setting", () => {
	assert.throws(
		() => readTeamConfig(teamFile({ triageModel: "sonnet" })),
		/orca\.config\.json.*triageModel/s,
	);
	assert.throws(
		() =>
			readTeamConfig(
				teamFile({ tracing: { enabled: true, exporter: "file" } }),
			),
		/orca\.config\.json.*tracing/s,
	);
	const root = dir();
	writeFileSync(join(root, "orca.config.json"), "{ not json");
	assert.throws(() => readTeamConfig(root), /orca\.config\.json/);
	assert.deepEqual(readTeamConfig(dir()), {});
});

test("tracing on without an endpoint warns once and stays off", () => {
	const file = { tracing: { enabled: true, exporter: "otlp" as const } };
	assert.deepEqual(readConfig({}, file).notices, [
		"warning  Tracing is on but no endpoint is set. Traces are dropped until OTEL_EXPORTER_OTLP_ENDPOINT is set in .env, or tracing.file is set in orca.config.json.",
	]);
	assert.deepEqual(
		readConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:6006" }, file)
			.notices,
		[],
	);
	assert.deepEqual(readConfig({}, { tracing: { enabled: false } }).notices, []);
});

test("the committed JSON Schema of the team file matches the zod source; run bun run schema", () => {
	const committed = readFileSync(
		new URL("../../schema/orca-config-1.json", import.meta.url),
		"utf8",
	);
	assert.equal(committed, teamConfigJsonSchema());
});

test("the repo is ORCA_REPO, else the git root of the working directory, else the working directory", () => {
	const root = dir();
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "packages/web"), { recursive: true });
	assert.equal(repoRoot({}, join(root, "packages/web")), root);
	assert.equal(repoRoot({ ORCA_REPO: "/elsewhere" }, root), "/elsewhere");
	const plain = dir();
	assert.equal(repoRoot({}, plain), plain);
});
