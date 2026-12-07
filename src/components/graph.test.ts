import assert from "node:assert";
import { test } from "node:test";
import { parallelOf } from "#/executor/fixtures";
import { applyRuleset } from "../lib/agent";
import type { Assessment, Setup } from "../lib/setup";
import { buildGraph, decisionsFor, viewOfHash } from "./graph";

test("a bare ticket link opens the canvas, a link to an agent its reasoning", () => {
	const file = "2026-12-07T09-04-22-372Z-fix-login";
	assert.deepStrictEqual(viewOfHash(""), {
		run: undefined,
		key: undefined,
		graph: true,
	});
	assert.deepStrictEqual(viewOfHash(`#${file}`), {
		run: file,
		key: undefined,
		graph: true,
	});
	assert.deepStrictEqual(viewOfHash(`#${file}/worker-1`), {
		run: file,
		key: "worker-1",
		graph: false,
	});
	assert.deepStrictEqual(
		viewOfHash(`#${file}/${encodeURIComponent("S1 tier")}`),
		{
			run: file,
			key: "S1 tier",
			graph: false,
		},
	);
	// A cut escape is dropped, and the ticket still opens on the canvas.
	assert.deepStrictEqual(viewOfHash(`#${file}/%E0%A4%A`), {
		run: file,
		key: undefined,
		graph: true,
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
	// Node ids are column-row; the column is the step's index.
	const stage = (id: string) =>
		id === "ticket" ? id : setup.steps[Number(id.split("-")[0])].stage;
	return buildGraph(setup.steps, packages).edges.map(
		(e) => `${stage(e.from)} ${e.from} > ${stage(e.to)} ${e.to}`,
	);
};

test("a solo ticket is a straight chain", () => {
	assert.deepStrictEqual(edgesOf([pkg("a")]), [
		"ticket ticket > work 0-0",
		"work 0-0 > review 1-0",
	]);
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
