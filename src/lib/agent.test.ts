import assert from "node:assert";
import { test } from "node:test";
import { type Assessment, applyRuleset } from "./agent";

type P = [
	id: string,
	area: Assessment["packages"][number]["area"],
	complexity: number,
	dependsOn?: string[],
];
const a = (
	risk: number,
	clarity: number,
	packages: P[],
	sensitive: Assessment["sensitive"] = [],
): Assessment => ({
	risk: { score: risk, reason: "r" },
	clarity: { score: clarity, reason: "c" },
	sensitive,
	packages: packages.map(([id, area, complexity, dependsOn = []]) => ({
		id,
		name: id,
		area,
		complexity,
		reason: "",
		dependsOn,
		files: 1,
		paths: [],
		humanHours: 1,
	})),
});
const stages = (plan: ReturnType<typeof applyRuleset>) =>
	plan.setup.steps.map(
		(s) => `${s.stage}:${s.agents.map((x) => x.model).join("+")}`,
	);
const rules = (plan: ReturnType<typeof applyRuleset>) =>
	plan.decisions.map((d) => d.rule);

test("a trivial ticket is one haiku worker and one review", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]));
	assert.equal(plan.setup.pattern, "solo");
	assert.deepEqual(stages(plan), ["work:haiku", "test:haiku", "review:opus"]);
	assert.deepEqual([plan.hardness.score, plan.hardness.label], [1, "trivial"]);
	assert.deepEqual(rules(plan), [
		"P1-solo",
		"S1-light-worker",
		"T1-existing-checks",
		"V2-single-review",
	]);
});

test("a chain of dependent packages goes to one agent, sized by the hardest", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["db", "data", 2],
			["api", "backend", 3, ["db"]],
			["ui", "frontend", 2, ["api"]],
		]),
	);
	assert.equal(plan.setup.pattern, "pipeline");
	assert.deepEqual(stages(plan), ["work:sonnet", "test:sonnet", "review:opus"]);
	assert.equal(plan.setup.steps[0].agents[0].packages?.length, 3);
});

test("independent packages run in parallel waves under an orchestrator", () => {
	const plan = applyRuleset(
		a(
			5,
			2,
			[
				["stripe", "third_party", 4],
				["state", "backend", 5, ["stripe"]],
				["ui", "frontend", 3, ["stripe"]],
				["admin", "frontend", 2],
			],
			["money", "production_data"],
		),
	);
	assert.equal(plan.setup.pattern, "parallel");
	assert.deepEqual(stages(plan), [
		"clarify:sonnet",
		"advise:fable",
		"orchestrate:opus",
		"work:sonnet+haiku",
		"work:opus+sonnet",
		"test:sonnet+sonnet",
		"review:opus+opus",
	]);
	assert.equal(plan.hardness.label, "very hard");
	assert.match(
		plan.setup.summary,
		/2 waves, tests \+ end-to-end run, opus review loop \+ security review$/,
	);
	const security = plan.decisions.find((d) => d.rule === "V3-security-review");
	assert.equal(security?.because, "a mistake could damage money");
});

test("two easy parallel packages only need a sonnet orchestrator", () => {
	const plan = applyRuleset(
		a(2, 4, [
			["button", "frontend", 2],
			["csv", "backend", 2],
		]),
	);
	assert.deepEqual(stages(plan), [
		"orchestrate:sonnet",
		"work:haiku+haiku",
		"test:haiku",
		"review:opus",
	]);
});

test("a dependency cycle still produces a plan", () => {
	const plan = applyRuleset(
		a(1, 5, [
			["x", "backend", 1, ["y"]],
			["y", "backend", 1, ["x"]],
		]),
	);
	assert.equal(plan.setup.waves, 1);
});

test("fable advises only on hard decisions", () => {
	const advised = (x: Assessment) =>
		applyRuleset(x).setup.steps.some((s) => s.stage === "advise");
	assert.equal(advised(a(4, 5, [["x", "backend", 1]])), true);
	assert.equal(advised(a(1, 5, [["x", "backend", 5]])), true);
	assert.equal(
		advised(
			a(1, 5, [
				["x", "backend", 4],
				["y", "frontend", 1],
				["z", "data", 1],
			]),
		),
		true,
	);
	assert.equal(advised(a(3, 3, [["x", "backend", 4]])), false);
});

test("another provider's models replace single tiers", () => {
	const plan = applyRuleset(a(1, 5, [["typo", "frontend", 1]]), {
		light: "gemini-flash",
		standard: "sonnet",
		strong: "gpt-5",
		frontier: "fable",
	});
	assert.deepEqual(stages(plan), [
		"work:gemini-flash",
		"test:gemini-flash",
		"review:gpt-5",
	]);
	assert.equal(plan.setup.steps[0].agents[0].tier, "light");
});
