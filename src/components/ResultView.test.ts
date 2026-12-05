import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "../lib/agent";
import type { Assessment } from "../lib/setup";
import { lighterText, rulesByStage } from "./ResultView";

const pkg = (id: string, complexity: number, dependsOn: string[] = []) => ({
	id,
	name: id,
	area: "backend" as const,
	complexity,
	reason: "",
	dependsOn,
	files: 1,
	paths: [],
	humanHours: 1,
});
const plan = (risk: number, packages: Assessment["packages"]) =>
	applyRuleset({
		risk: { score: risk, reason: "r" },
		clarity: { score: 4, reason: "c" },
		sensitive: ["money"],
		packages,
	});

test("every rule is listed once, the pattern first, then by the stage of its first agent", () => {
	const p = plan(5, [pkg("a", 5), pkg("b", 3), pkg("c", 3, ["a"])]);
	const groups = rulesByStage(p);
	assert.strictEqual(groups[0].stage, "pattern");
	assert.deepStrictEqual(
		groups.flatMap((g) => g.decisions.map((d) => d.rule)).sort(),
		p.decisions.map((d) => d.rule).sort(),
	);
	// The standard worker rule places workers in two waves but is listed once.
	assert.strictEqual(
		groups
			.flatMap((g) => g.decisions)
			.filter((d) => d.rule === "S2-standard-worker").length,
		1,
	);
});

test("the lighter text names every driver at the score with its target", () => {
	const { hardness } = plan(5, [pkg("a", 5)]);
	const text = lighterText(hardness);
	for (const l of hardness.lighter)
		assert.ok(text.includes(`${l.driver} goes from ${l.now}`), text);
	assert.match(text, /^Hardness drops to 4 only when /);
});

test("hardness 1 has nothing lighter", () => {
	const { hardness } = applyRuleset({
		risk: { score: 1, reason: "r" },
		clarity: { score: 5, reason: "c" },
		sensitive: [],
		packages: [pkg("a", 1)],
	});
	assert.strictEqual(lighterText(hardness), "Hardness 1 is the lowest level.");
});
