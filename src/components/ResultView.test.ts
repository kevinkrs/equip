import assert from "node:assert";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setupOf } from "../executor/fixtures";
import { applyRuleset } from "../lib/agent";
import { modelName } from "../lib/model";
import type { Assessment } from "../lib/setup";
import {
	driverRows,
	isCompact,
	lighterText,
	resolveSelection,
	rulesByStage,
	TriageMeta,
	ticketLink,
} from "./ResultView";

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

test("a stale or unknown hash key selects nothing and narrows nothing", () => {
	const p = plan(5, [pkg("a", 5), pkg("b", 3)]);
	for (const key of ["ticket", "2-0", "rule:no-such-rule", undefined])
		assert.deepStrictEqual(resolveSelection(p, key), {
			agent: undefined,
			rule: undefined,
			narrow: false,
		});
});

test("the pattern rule is selectable but narrows no agents, an agent narrows to its rule", () => {
	const p = plan(5, [pkg("a", 5), pkg("b", 3)]);
	const pattern = resolveSelection(p, "rule:P2-pipeline");
	assert.strictEqual(pattern.rule, "P2-pipeline");
	assert.strictEqual(pattern.narrow, false);
	const worker = resolveSelection(p, "work-1");
	assert.strictEqual(worker.agent?.id, "work-1");
	assert.strictEqual(worker.rule, worker.agent?.rule);
	assert.strictEqual(worker.narrow, true);
});

test("at hardness 1 every driver sets the score", () => {
	const assessment = {
		risk: { score: 1, reason: "r" },
		clarity: { score: 5, reason: "c" },
		sensitive: [],
		packages: [pkg("a", 1)],
	};
	const { hardness } = applyRuleset(assessment);
	const rows = driverRows({
		assessment,
		hardness: hardness as Parameters<typeof driverRows>[0]["hardness"],
	});
	assert.ok(
		rows.every((r) => r.sets),
		JSON.stringify(rows),
	);
});

test("the lighter text follows the score, not the target list", () => {
	assert.strictEqual(
		lighterText({ score: 4, lighter: [] }),
		"The ruleset names no target that would bring hardness below 4.",
	);
	assert.strictEqual(
		lighterText({
			score: 1,
			lighter: [{ driver: "risk", now: 1, target: 0 }],
		}),
		"Hardness 1 is the lowest level.",
	);
});

test("only an https link is offered, and Asana only for Asana's host", () => {
	const ticket = (url?: string, source = "asana") => ({
		source,
		title: "t",
		text: "t",
		url,
	});
	assert.deepStrictEqual(ticketLink(ticket("https://app.asana.com/0/0/1")), {
		href: "https://app.asana.com/0/0/1",
		label: "Open in Asana",
	});
	// A forged row: an Asana label must not lead elsewhere.
	assert.strictEqual(
		ticketLink(ticket("https://app.asana.com.evil.example/0/0/1"))?.label,
		"Open the ticket",
	);
	assert.strictEqual(ticketLink(ticket("javascript:alert(1)")), undefined);
	assert.strictEqual(
		ticketLink(ticket("http://app.asana.com/0/0/1")),
		undefined,
	);
	assert.strictEqual(ticketLink(ticket("not a url")), undefined);
	assert.strictEqual(ticketLink(ticket()), undefined);
});

test("a setup of one or two agents is compact, three or more is not", () => {
	assert.strictEqual(isCompact(plan(2, [pkg("a", 2)])), true);
	// v6: clarify first, one worker, one reviewer.
	const three = applyRuleset({
		risk: { score: 5, reason: "r" },
		clarity: { score: 1, reason: "c" },
		sensitive: [],
		packages: [pkg("a", 3)],
	});
	assert.strictEqual(
		three.setup.steps.reduce((n, s) => n + s.agents.length, 0),
		3,
	);
	assert.strictEqual(isCompact(three), false);
});

test("a session triage's meta line says tokens and cost are unknown; another harness shows its 0s", () => {
	const t = setupOf([pkg("a", 2)]);
	const meta = (harness: string) =>
		renderToStaticMarkup(
			createElement(TriageMeta, {
				t: {
					...t,
					triage: {
						model: "anthropic:claude-sonnet-5-5",
						harness,
						inputTokens: 0,
						outputTokens: 0,
						seconds: 0,
					},
				},
			}),
		).replace(/<[^>]+>/g, "");
	const model = modelName("anthropic:claude-sonnet-5-5");
	assert.strictEqual(
		meta("session"),
		`Triage ${model} in your session · tokens and cost unknown · ruleset v6`,
	);
	assert.strictEqual(
		meta("model"),
		`Triage ${model} · 0 tokens · 0.0 s · ruleset v6`,
	);
});
