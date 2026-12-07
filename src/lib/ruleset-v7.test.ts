import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "./agent";
import bench from "./bench-v6.json";
import type { Assessment } from "./setup";

type Plan = ReturnType<typeof applyRuleset>;
// [id, area, complexity, humanHours, dependsOn]
type K = [
	id: string,
	area: Assessment["packages"][number]["area"],
	complexity: number,
	hours: number,
	dependsOn?: string[],
];
const k = (
	risk: number,
	packages: K[],
	sensitive: Assessment["sensitive"] = [],
	clarity = 4,
): Assessment => ({
	risk: { score: risk, reason: "r" },
	clarity: { score: clarity, reason: "c" },
	sensitive,
	packages: packages.map(
		([id, area, complexity, humanHours, dependsOn = []]) => ({
			id,
			name: id,
			area,
			complexity,
			reason: "",
			dependsOn,
			files: 1,
			paths: [],
			humanHours,
		}),
	),
});
const rules = (plan: Plan) => plan.decisions.map((d) => d.rule);
const stepOf = (plan: Plan, stage: string) =>
	plan.setup.steps.find((s) => s.stage === stage)?.agents[0];

const triggers: [string, Assessment, boolean][] = [
	[
		"15.5 h across 2 areas is simple",
		k(2, [
			["a", "backend", 3, 8],
			["b", "data", 3, 7.5],
		]),
		false,
	],
	[
		"16 h across 2 areas is complex",
		k(2, [
			["a", "backend", 3, 8],
			["b", "data", 3, 8],
		]),
		true,
	],
	[
		"16 h in 1 area is simple",
		k(2, [
			["a", "backend", 3, 8],
			["b", "backend", 3, 8],
		]),
		false,
	],
	[
		"complexity 4, money and risk 4 is complex",
		k(4, [["pay", "backend", 4, 2]], ["money"]),
		true,
	],
	[
		"complexity 4, auth and risk 4 is complex",
		k(4, [["pay", "backend", 4, 2]], ["auth"]),
		true,
	],
	[
		"K-risk at risk 3 is simple",
		k(3, [["pay", "backend", 4, 2]], ["money"]),
		false,
	],
	[
		"K-risk with personal_data instead of money is simple",
		k(4, [["pay", "backend", 4, 2]], ["personal_data"]),
		false,
	],
	[
		"K-risk at complexity 3 is simple",
		k(4, [["pay", "backend", 3, 2]], ["money"]),
		false,
	],
	[
		"both triggers together are complex",
		k(
			4,
			[
				["pay", "backend", 4, 10],
				["ui", "frontend", 2, 6],
			],
			["money"],
		),
		true,
	],
];
for (const [name, input, complex] of triggers)
	test(`v7 trigger: ${name}`, () => {
		const plan = applyRuleset(input);
		assert.equal(rules(plan).includes("K-complex"), complex);
		assert.equal(plan.setup.summary.startsWith("complex ticket"), complex);
	});

test("the complex decision names the numbers of each trigger that holds", () => {
	const both = applyRuleset(
		k(
			4,
			[
				["pay", "backend", 4, 10],
				["ui", "frontend", 2, 6],
			],
			["money"],
		),
	).decisions.find((d) => d.rule === "K-complex");
	assert.equal(
		both?.because,
		"the packages add up to 16 h across 2 areas, and a package is complexity 4/5 at risk 4/5 and a mistake could damage money",
	);
	assert.match(both?.lighterIf ?? "", /under 16 h/);
	const size = applyRuleset(
		k(2, [
			["a", "backend", 3, 8],
			["b", "data", 3, 8],
		]),
	).decisions.find((d) => d.rule === "K-complex");
	assert.equal(size?.because, "the packages add up to 16 h across 2 areas");
});

test("a complex ticket runs clarify, design, work, review, design review, each new step a strong reviewer on its packages", () => {
	const plan = applyRuleset(
		k(
			5,
			[
				["api", "backend", 4, 10],
				["ui", "frontend", 3, 8, ["api"]],
			],
			["money"],
			2,
		),
	);
	assert.deepEqual(
		plan.setup.steps.map((s) => `${s.stage} ${s.label}`),
		[
			"clarify Clarify",
			"design Design",
			"work Work",
			"review Review",
			"design-review Design review",
		],
	);
	assert.deepEqual(rules(plan), [
		"P2-pipeline",
		"K-complex",
		"C1-clarify-first",
		"K1-design-stop",
		"S2-standard-worker",
		"K4-strong-review",
		"K3-design-review",
	]);
	const agents = plan.setup.steps.flatMap((s) => s.agents);
	assert.deepEqual(
		agents.map(
			(x) => `${x.id} ${x.role} ${x.tier} ${x.model} ${x.packages.join(",")}`,
		),
		[
			"clarify-1 clarifier standard anthropic:claude-sonnet-5-5 ",
			"design-1 reviewer strong anthropic:claude-opus-5-5 api",
			"work-1 worker standard anthropic:claude-sonnet-5-5 api,ui",
			"review-1 reviewer strong anthropic:claude-opus-5-5 api,ui",
			"design-review-1 reviewer strong anthropic:claude-opus-5-5 ui",
		],
	);
	for (const x of agents)
		assert.ok(
			plan.decisions.some((d) => d.rule === x.rule),
			x.id,
		);
	assert.equal(
		plan.setup.summary,
		"complex ticket, clarify first, claude-opus-5-5 design stop, 1 claude-sonnet-5-5 worker, claude-opus-5-5 review of 2 packages with a security check, claude-opus-5-5 design review",
	);
	assert.match(stepOf(plan, "review")?.does ?? "", /security/);
});

test("K1 adds the design stop only when money or auth is flagged, for the complexity-4 packages", () => {
	const big: K[] = [
		["api", "backend", 4, 10],
		["db", "data", 2, 8],
	];
	assert.equal(stepOf(applyRuleset(k(2, big)), "design"), undefined);
	assert.equal(
		stepOf(applyRuleset(k(2, big, ["personal_data"])), "design"),
		undefined,
	);
	for (const flag of ["money", "auth"] as const)
		assert.deepEqual(
			stepOf(applyRuleset(k(2, big, [flag])), "design")?.packages,
			["api"],
		);
	// Money on a complex ticket without a complexity-4 package leaves nothing to design.
	const flat: K[] = [
		["api", "backend", 3, 10],
		["db", "data", 2, 8],
	];
	assert.equal(
		stepOf(applyRuleset(k(2, flat, ["money"])), "design"),
		undefined,
	);
});

test("K4 reviews the complexity-4 packages, or all of them on money, auth or personal data, but not production data", () => {
	const big: K[] = [
		["api", "backend", 4, 10],
		["db", "data", 2, 8],
	];
	const review = (s: Assessment["sensitive"]) => {
		const agent = stepOf(applyRuleset(k(2, big, s)), "review");
		return [agent?.rule, agent?.packages];
	};
	assert.deepEqual(review([]), ["K4-strong-review", ["api"]]);
	assert.deepEqual(review(["production_data"]), ["K4-strong-review", ["api"]]);
	for (const flag of ["money", "auth", "personal_data"] as const)
		assert.deepEqual(review([flag]), ["K4-strong-review", ["api", "db"]]);
});

test("K4 falls back to v6's review rule when no package qualifies", () => {
	const small: K[] = [
		["api", "backend", 3, 10],
		["db", "data", 2, 8],
	];
	const risk4 = applyRuleset(k(4, small));
	assert.equal(stepOf(risk4, "review")?.rule, "V2-single-review");
	assert.match(risk4.setup.summary, /one claude-sonnet-5-5 review$/);
	assert.equal(
		stepOf(applyRuleset(k(5, small)), "review")?.rule,
		"V1-review-loop",
	);
	assert.equal(stepOf(applyRuleset(k(3, small)), "review"), undefined);
});

test("K3 reviews the design of the frontend packages only", () => {
	const plan = applyRuleset(
		k(2, [
			["api", "backend", 3, 6],
			["form", "frontend", 2, 5],
			["list", "frontend", 2, 5],
		]),
	);
	assert.deepEqual(stepOf(plan, "design-review")?.packages, ["form", "list"]);
	const backend: K[] = [
		["api", "backend", 3, 8],
		["db", "data", 3, 8],
	];
	assert.equal(stepOf(applyRuleset(k(2, backend)), "design-review"), undefined);
	// A simple ticket with a frontend package gets no design review.
	assert.equal(
		stepOf(applyRuleset(k(2, [["ui", "frontend", 2, 4]])), "design-review"),
		undefined,
	);
});

// The 13 bench tasks' latest v6 setups: only 8948 (24 h, 2 areas) is complex, every other keeps v6's setup.
test("v7 gives the saved v6 bench setups unchanged, except the one complex task", () => {
	const complex: string[] = [];
	for (const { task, assessment, v6 } of bench) {
		const plan = applyRuleset(assessment as Assessment);
		if (rules(plan).includes("K-complex")) complex.push(task);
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
