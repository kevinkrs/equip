import assert from "node:assert";
import { test } from "node:test";
import { parallelOf } from "#/executor/fixtures";
import { applyRuleset } from "../lib/agent";
import type { Assessment, Setup } from "../lib/setup";
import { buildGraph, decisionsFor, modelLabel, viewOfHash } from "./graph";

test("the UI names Claude models by family and version, anything else by its raw ID", () => {
	assert.equal(modelLabel("claude-sonnet-5-5"), "Sonnet 5.5");
	assert.equal(modelLabel("anthropic:claude-fable-5-2"), "Fable 5.2");
	assert.equal(modelLabel("anthropic:claude-haiku-5-5-20261001"), "Haiku 5.5");
	assert.equal(modelLabel("openai:gpt-5.1-mini"), "gpt-5.1-mini");
	assert.equal(modelLabel("claude-opus-4-20250514"), "claude-opus-4-20250514");
});

test("a link names a ticket, and maybe an agent; a broken escape drops only the agent", () => {
	const file = "2026-12-07T09-04-22-372Z-fix-login";
	assert.deepStrictEqual(viewOfHash(""), {
		run: undefined,
		key: undefined,
	});
	assert.deepStrictEqual(viewOfHash(`#${file}`), {
		run: file,
		key: undefined,
	});
	assert.deepStrictEqual(viewOfHash(`#${file}/worker-1`), {
		run: file,
		key: "worker-1",
	});
	assert.deepStrictEqual(
		viewOfHash(`#${file}/${encodeURIComponent("S1 tier")}`),
		{
			run: file,
			key: "S1 tier",
		},
	);
	assert.deepStrictEqual(viewOfHash(`#${file}/%E0%A4%A`), {
		run: file,
		key: undefined,
	});
});

const pkg = (id: string, dependsOn: string[] = []) => ({
	id,
	name: id,
	area: "backend" as const,
	complexity: 3,
	reason: "",
	dependsOn,
	files: 1,
	paths: [],
	humanHours: 1,
});
const edgesOf = (
	packages: Assessment["packages"],
	setup: Pick<Setup["setup"], "steps"> = applyRuleset({
		risk: { score: 4, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: [],
		packages,
	}).setup,
) => {
	const { nodes, edges } = buildGraph(setup.steps, packages);
	const stage = (id: string) =>
		id === "ticket" ? id : nodes.find((n) => n.id === id)?.step?.stage;
	return edges.map(
		(e) => `${stage(e.from)} ${e.from} > ${stage(e.to)} ${e.to}`,
	);
};

test("a solo ticket is a straight chain", () => {
	assert.deepStrictEqual(edgesOf([pkg("a")]), [
		"ticket ticket > work 0-0",
		"work 0-0 > review 1-0",
	]);
});

test("a complex ticket chains design and work, and the design review sits beside the review after the work", () => {
	const packages = [
		{ ...pkg("api"), complexity: 4, humanHours: 10 },
		{ ...pkg("ui", ["api"]), area: "frontend" as const, humanHours: 8 },
	];
	const plan = applyRuleset({
		risk: { score: 4, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: ["money"],
		packages,
	});
	assert.deepStrictEqual(edgesOf(packages, plan.setup), [
		"ticket ticket > design 0-0",
		"design 0-0 > work 1-0",
		"work 1-0 > review 2-0",
		"work 1-0 > design-review 2-1",
	]);
	assert.deepStrictEqual(
		buildGraph(plan.setup.steps, packages).columns.map((c) => [c.label, c.ids]),
		[
			["Ticket", ["ticket"]],
			["Design", ["0-0"]],
			["Work", ["1-0"]],
			["Review", ["2-0", "2-1"]],
		],
	);
});

test("waves of a v5 setup follow dependencies, and review starts from the work nothing depends on", () => {
	// Wave 1: a, b. Wave 2: c (needs a). b and c are the ends of the work.
	const waves = [[pkg("a"), pkg("b")], [pkg("c", ["a"])]];
	assert.deepStrictEqual(
		edgesOf(waves.flat(), parallelOf(waves, { risk: 4 }).setup),
		[
			"ticket ticket > orchestrate 0-0",
			"orchestrate 0-0 > work 1-0",
			"orchestrate 0-0 > work 1-1",
			"work 1-0 > work 2-0",
			"work 1-1 > review 3-0",
			"work 2-0 > review 3-0",
		],
	);
});

test("an agent's decisions are the ones of its rule, even when reasons match", () => {
	const plan = applyRuleset({
		risk: { score: 4, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: [],
		packages: [pkg("pay")],
	});
	// Matching by reason would mix up decisions that give the same one.
	for (const d of plan.decisions) d.because = "same";
	const agents = plan.setup.steps.flatMap((s) => s.agents);
	const rulesOf = (role: string) =>
		agents
			.filter((x) => x.role === role)
			.flatMap((x) => decisionsFor(plan, x))
			.map((d) => d.rule);
	assert.deepStrictEqual(rulesOf("worker"), ["S2-standard-worker"]);
	assert.deepStrictEqual(rulesOf("reviewer"), ["V2-single-review"]);
});
