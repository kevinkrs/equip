import assert from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyRuleset } from "./agent";
import { parseSetup, SETUP_SCHEMA, setupJsonSchema } from "./setup";

const assessment = {
	risk: { score: 4, reason: "r" },
	clarity: { score: 4, reason: "c" },
	sensitive: ["money" as const],
	packages: [
		{
			id: "pay",
			name: "pay",
			area: "backend" as const,
			complexity: 2,
			reason: "",
			dependsOn: [],
			files: 1,
			paths: [],
			humanHours: 1,
		},
	],
};
const plan = applyRuleset(assessment);
const setup = {
	schema: SETUP_SCHEMA,
	ruleset: "6",
	ticket: { source: "text", title: "Fix pay", text: "Fix pay\n\nDetails" },
	project: { name: "shop", profileHash: "ab12" },
	assessment,
	...plan,
	triage: {
		model: "anthropic:claude-sonnet-5",
		harness: "model",
		inputTokens: 10,
		outputTokens: 5,
		seconds: 1.5,
	},
};

test("a setup from the ruleset is a valid equip.setup/1.0", () => {
	assert.equal(SETUP_SCHEMA, "equip.setup/1.0");
	assert.deepStrictEqual(parseSetup(structuredClone(setup)), setup);
});

test("a later minor version with unknown fields is read", () => {
	const later = { ...setup, schema: "equip.setup/1.3", cost: { usd: 1 } };
	assert.equal(parseSetup(later).schema, "equip.setup/1.3");
});

test("another major version is refused with a clear message", () => {
	assert.throws(
		() => parseSetup({ ...setup, schema: "equip.setup/2.0" }),
		/equip\.setup\/2\.0.*equip\.setup\/1/,
	);
	assert.throws(() => parseSetup({}), /undefined.*equip\.setup\/1/);
});

test("a setup missing a required field is refused", () => {
	const { decisions: _, ...broken } = setup;
	assert.throws(() => parseSetup(broken), /decisions/);
});

test("the committed JSON Schema matches the zod source; run bun run schema", () => {
	const committed = readFileSync(
		new URL("../../schema/equip-setup-1.json", import.meta.url),
		"utf8",
	);
	assert.equal(committed, setupJsonSchema());
});

test("an agent model without a provider is refused", () => {
	const s = structuredClone(setup);
	s.setup.steps[0].agents[0].model = "haiku";
	assert.throws(() => parseSetup(s), /model/);
});

test("an agent id that could escape a file path is refused", () => {
	for (const id of ["../work-1", "work 1", "Work-1", "a/b", ""]) {
		const s = structuredClone(setup);
		s.setup.steps[0].agents[0].id = id;
		assert.throws(() => parseSetup(s), /id/, id);
	}
});

test("duplicate agent ids are refused", () => {
	const s = structuredClone(setup);
	s.setup.steps[1].agents[0].id = s.setup.steps[0].agents[0].id;
	assert.throws(() => parseSetup(s), /duplicate agent id work-1/);
});

test("an agent package that is not in the assessment is refused", () => {
	const s = structuredClone(setup);
	s.setup.steps[0].agents[0].packages = ["ghost"];
	assert.throws(() => parseSetup(s), /unknown package ghost/);
});

test("unknown fields inside the assessment survive parsing", () => {
	const s = structuredClone(setup);
	Object.assign(s.assessment.packages[0], { owner: "team-a" });
	Object.assign(s.assessment.risk, { source: "x" });
	const parsed = parseSetup(s);
	assert.equal(
		(parsed.assessment.packages[0] as { owner?: string }).owner,
		"team-a",
	);
	assert.equal((parsed.assessment.risk as { source?: string }).source, "x");
});
