import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "./agent";
import bench from "./bench-v6.json";
import type { Assessment } from "./setup";

// The 13 bench tasks' latest v6 setups: only 8948 (24 h, 2 areas) is complex, every other keeps v6's setup.
test("v7 gives the saved v6 bench setups unchanged, except the one complex task", () => {
	const complex: string[] = [];
	for (const { task, assessment, v6 } of bench) {
		const plan = applyRuleset(assessment as Assessment);
		if (plan.decisions.some((d) => d.rule === "K-complex")) complex.push(task);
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
	assert.deepEqual(complex, ["8948"]);
});
