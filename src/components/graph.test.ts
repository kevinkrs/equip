import assert from "node:assert";
import { test } from "node:test";
import { type Assessment, applyRuleset } from "../lib/agent";
import { buildGraph } from "./graph";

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
	return buildGraph(setup.steps).edges.map(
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
