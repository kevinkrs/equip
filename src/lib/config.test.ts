import assert from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ENV_KEYS, readConfig } from "./config";
import { NAME } from "./name";

test("defaults apply when nothing, or only empty values, are set", () => {
	const c = readConfig({ ORCA_MODEL_LIGHT: "", ORCA_AGENT_MODEL: "" });
	assert.equal(c.agentModel, "anthropic:claude-sonnet-5");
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
