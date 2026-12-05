import assert from "node:assert";
import { test } from "node:test";
import { readConfig } from "./config";

test("defaults apply when nothing, or only empty values, are set", () => {
	const c = readConfig({ TRIAGE_MODEL_LIGHT: "", TRIAGE_AGENT_MODEL: "" });
	assert.equal(c.agentModel, "anthropic:claude-sonnet-5");
	assert.deepEqual(c.models, {
		light: "haiku",
		standard: "sonnet",
		strong: "opus",
		frontier: "fable",
	});
	assert.deepEqual(c.webSearch, { maxUses: 3 });
});

test("tiers, search and the agent model can be overridden", () => {
	const c = readConfig({
		TRIAGE_AGENT_MODEL: "openai:gpt-5",
		TRIAGE_MODEL_LIGHT: "gemini-flash",
		TRIAGE_WEB_SEARCH_MAX_USES: "5",
	});
	assert.equal(c.models.light, "gemini-flash");
	assert.equal(c.models.strong, "opus");
	assert.equal(c.webSearch, undefined);
	assert.equal(readConfig({ TRIAGE_WEB_SEARCH: "false" }).webSearch, undefined);
	assert.deepEqual(readConfig({ TRIAGE_WEB_SEARCH_MAX_USES: "5" }).webSearch, {
		maxUses: 5,
	});
});

test("a malformed setting stops the app with its name", () => {
	assert.throws(
		() => readConfig({ TRIAGE_AGENT_MODEL: "sonnet" }),
		/TRIAGE_AGENT_MODEL/,
	);
	assert.throws(
		() => readConfig({ TRIAGE_WEB_SEARCH_MAX_USES: "0" }),
		/TRIAGE_WEB_SEARCH_MAX_USES/,
	);
});

test("the starter's DEEPAGENT_MODEL is used when TRIAGE_AGENT_MODEL is not set", () => {
	assert.equal(
		readConfig({ DEEPAGENT_MODEL: "openai:local" }).agentModel,
		"openai:local",
	);
	assert.equal(
		readConfig({
			DEEPAGENT_MODEL: "openai:local",
			TRIAGE_AGENT_MODEL: "ollama:qwen",
		}).agentModel,
		"ollama:qwen",
	);
});

test("the plain model harness has no web search", () => {
	const c = readConfig({
		TRIAGE_HARNESS: "model",
		TRIAGE_TRACE_FILE: "t.jsonl",
	});
	assert.deepEqual(
		[c.harness, c.webSearch, c.traceFile],
		["model", undefined, "t.jsonl"],
	);
	assert.equal(readConfig({}).harness, "deepagents");
	assert.throws(() => readConfig({ TRIAGE_HARNESS: "crew" }), /TRIAGE_HARNESS/);
});

test("provider names with hyphens and model names with colons are accepted", () => {
	for (const model of ["google-genai:gemini-flash", "ollama:qwen3.8:27b-mlx"])
		assert.equal(readConfig({ TRIAGE_AGENT_MODEL: model }).agentModel, model);
});
