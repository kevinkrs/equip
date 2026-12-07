import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "./agent";
import bench from "./bench-v6.json";
import type { Assessment } from "./setup";

// The 13 bench tasks' latest v6 setups: under 7.1 none is complex; 8948 (24 h) was complex under v7's 16 h and has no saved v6 setup to compare.
test("v7.1 gives every saved v6 bench setup unchanged", () => {
	const complex: string[] = [];
	const unsaved: string[] = [];
	for (const { task, assessment, v6 } of bench) {
		const plan = applyRuleset(assessment as Assessment);
		if (plan.decisions.some((d) => d.rule === "K-complex")) complex.push(task);
		else if (!v6) unsaved.push(task);
		else
			assert.deepStrictEqual(
				JSON.parse(
					JSON.stringify({ setup: plan.setup, decisions: plan.decisions }),
				),
				v6,
				task,
			);
	}
	assert.equal(bench.length, 13);
	assert.deepEqual(complex, []);
	assert.deepEqual(unsaved, ["8948"]);
});
