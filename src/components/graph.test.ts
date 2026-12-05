import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "../lib/agent";
import type { Assessment } from "../lib/setup";
import { buildGraph, decisionsFor } from "./graph";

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
const edgesOf = (packages: Assessment["packages"]) => {
	const { setup } = applyRuleset({
		risk: { score: 3, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: [],
		packages,
	});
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
		"work 0-0 > test 1-0",
		"test 1-0 > review 2-0",
	]);
});

test("waves follow dependencies, and tests start from the work nothing depends on", () => {
	// Wave 1: a, b. Wave 2: c (needs a). b and c are the ends of the work.
	assert.deepStrictEqual(edgesOf([pkg("a"), pkg("b"), pkg("c", ["a"])]), [
		"ticket ticket > orchestrate 0-0",
		"orchestrate 0-0 > work 1-0",
		"orchestrate 0-0 > work 1-1",
		"work 1-0 > work 2-0",
		"work 1-1 > test 3-0",
		"work 2-0 > test 3-0",
		"test 3-0 > review 4-0",
	]);
});

test("an agent's decisions are the ones of its rule, even when reasons match", () => {
	const plan = applyRuleset({
		risk: { score: 2, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: ["money"],
		packages: [pkg("pay")],
	});
	const agents = plan.setup.steps.flatMap((s) => s.agents);
	// T3 and V3 give the same reason, so matching by reason would mix them up.
	const because = (role: string) =>
		agents.find((x) => x.role === role)?.because;
	assert.equal(because("end-to-end tester"), "a mistake could damage money");
	assert.equal(because("security reviewer"), because("end-to-end tester"));
	const rulesOf = (role: string) =>
		agents
			.filter((x) => x.role === role)
			.flatMap((x) => decisionsFor(plan, x))
			.map((d) => d.rule);
	assert.deepStrictEqual(rulesOf("end-to-end tester"), ["T3-end-to-end"]);
	assert.deepStrictEqual(rulesOf("security reviewer"), ["V3-security-review"]);
});
