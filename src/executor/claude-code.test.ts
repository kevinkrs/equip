import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "#/lib/agent";
import { type Assessment, parseSetup, SETUP_SCHEMA } from "#/lib/setup";
import { planRun } from "./claude-code";

const models = {
	light: "anthropic:claude-haiku-5-5",
	standard: "anthropic:claude-sonnet-5-5",
	strong: "anthropic:claude-opus-5-5",
	frontier: "anthropic:claude-fable-5-2",
};
const pkg = (
	id: string,
	complexity: number,
	dependsOn: string[] = [],
): Assessment["packages"][number] => ({
	id,
	name: `Package ${id}`,
	area: "backend",
	complexity,
	reason: "",
	dependsOn,
	files: 1,
	paths: [`src/${id}.ts`],
	humanHours: 1,
});
const setupOf = (
	packages: Assessment["packages"],
	{ risk = 2, clarity = 4, tiers = models } = {},
) => {
	const assessment: Assessment = {
		risk: { score: risk, reason: "r" },
		clarity: { score: clarity, reason: "c" },
		sensitive: [],
		packages,
	};
	return parseSetup({
		schema: SETUP_SCHEMA,
		ruleset: "5",
		ticket: { source: "text", title: "Fix pay", text: "Fix pay\n\nDetails" },
		project: { name: "shop", profileHash: "ab12" },
		assessment,
		...applyRuleset(assessment, tiers),
		triage: {
			model: "anthropic:claude-sonnet-5",
			harness: "model",
			inputTokens: 1,
			outputTokens: 1,
			seconds: 1,
		},
	});
};
const opts = {
	repo: "/repo",
	runDir: "/runs/r1",
	configRoot: "/tmp/orca-cfg",
	setupHash: "h1",
};

test("a solo setup runs one claude -p per agent with flags from its role", () => {
	const plan = planRun(setupOf([pkg("pay", 2)]), opts);
	const work = plan.find((p) => p.stage === "work");
	assert.deepStrictEqual(work?.argv, [
		"-p",
		"--output-format",
		"json",
		"--model",
		"claude-haiku-5-5",
		"--tools",
		"Read,Grep,Glob,Edit,Write,Bash",
		"--max-turns",
		"40",
		"--settings",
		"/runs/r1/settings/work-1.json",
		"--setting-sources",
		"project",
		"--strict-mcp-config",
		"--permission-mode",
		"dontAsk",
		"--append-system-prompt-file",
		"/runs/r1/prompts/work-1.md",
	]);
	assert.equal(work?.cwd, "/repo");
	assert.equal(work?.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
	const prompt = work?.files["/runs/r1/prompts/work-1.md"] ?? "";
	for (const part of ["Package pay", "backend", "src/pay.ts"])
		assert.ok(prompt.includes(part), part);
	// The first stage has nothing before it to read.
	assert.ok(!prompt.includes("summaries"));

	const review = plan.find((p) => p.stage === "review");
	assert.deepStrictEqual(review?.argv.slice(5, 9), [
		"--tools",
		"Read,Grep,Glob",
		"--max-turns",
		"15",
	]);
	assert.ok(
		review?.files["/runs/r1/prompts/review-1.md"].includes(
			"/runs/r1/summaries/",
		),
	);
});

test("each process gets a fresh config dir of its own under configRoot", () => {
	const plan = planRun(setupOf([pkg("pay", 2)]), opts);
	assert.deepStrictEqual(
		plan.map((p) => p.env.CLAUDE_CONFIG_DIR),
		["/tmp/orca-cfg/work-1", "/tmp/orca-cfg/test-1", "/tmp/orca-cfg/review-1"],
	);
});

test("each process allows exactly its role's tools, so -p never needs a prompt", () => {
	const plan = planRun(
		setupOf([pkg("a", 2), pkg("b", 2), pkg("c", 3, ["a", "b"])]),
		opts,
	);
	const allow = (p: (typeof plan)[number]) =>
		JSON.parse(p.files[`/runs/r1/settings/${p.agent}.json`]).permissions.allow;
	assert.deepStrictEqual(allow(plan[0]), ["Agent", "Read", "Grep", "Glob"]);
	assert.deepStrictEqual(allow(plan[1]), [
		"Read",
		"Grep",
		"Glob",
		"Edit",
		"Write",
		"Bash",
	]);
	assert.deepStrictEqual(allow(plan[2]), ["Read", "Grep", "Glob"]);
	for (const p of plan) {
		assert.equal(p.argv[p.argv.indexOf("--permission-mode") + 1], "dontAsk");
		assert.ok(p.argv.includes("--strict-mcp-config"));
	}
});

test("a relative runDir is resolved against the repo", () => {
	const [work] = planRun(setupOf([pkg("pay", 2)]), {
		...opts,
		runDir: ".orca/runs/r1",
	});
	assert.ok("/repo/.orca/runs/r1/prompts/work-1.md" in work.files);
	assert.match(work.env.OTEL_RESOURCE_ATTRIBUTES, /orca\.run_id=r1,/);
});

test("the untrusted ticket goes to stdin, never into a system prompt", () => {
	for (const setup of [
		setupOf([pkg("pay", 2)]),
		setupOf([pkg("a", 2), pkg("b", 2)]),
	])
		for (const p of [
			...planRun(setup, opts),
			...planRun(setup, { ...opts, tierOnly: true }),
		]) {
			assert.equal(p.stdin, "# Ticket: Fix pay\n\nFix pay\n\nDetails\n");
			for (const content of Object.values(p.files))
				assert.ok(!content.includes("Details"), p.agent);
		}
});

test("a pipeline runs its stages in order, one process per agent", () => {
	const setup = setupOf([pkg("a", 4), pkg("b", 3, ["a"])], {
		risk: 4,
		clarity: 2,
	});
	assert.equal(setup.setup.pattern, "pipeline");
	const plan = planRun(setup, opts);
	assert.deepStrictEqual(
		plan.map((p) => `${p.stage}:${p.agent}`),
		[
			"clarify:clarify-1",
			"advise:advise-1",
			"work:work-1",
			"test:test-1",
			"test:test-2",
			"review:review-1",
		],
	);
	const advise = plan[1];
	assert.ok(advise.argv.includes("claude-fable-5-2"));
	assert.ok(
		advise.files["/runs/r1/prompts/advise-1.md"].includes(
			"/runs/r1/summaries/",
		),
	);
});

test("no stage runs that the setup does not have", () => {
	const plan = planRun(setupOf([pkg("pay", 2)]), opts);
	assert.deepStrictEqual(
		plan.map((p) => p.stage),
		["work", "test", "review"],
	);
});

test("parallel work is one orchestrator process with its workers as --agents", () => {
	const setup = setupOf([pkg("a", 2), pkg("b", 2), pkg("c", 3, ["a", "b"])]);
	assert.equal(setup.setup.pattern, "parallel");
	const plan = planRun(setup, opts);
	assert.deepStrictEqual(
		plan.map((p) => `${p.stage}:${p.agent}`),
		["work:orchestrate-1", "test:test-1", "review:review-1"],
	);
	const work = plan[0];
	const at = (flag: string) => work.argv[work.argv.indexOf(flag) + 1];
	assert.equal(at("--agent"), "orchestrator");
	assert.equal(at("--agents"), "/runs/r1/agents.json");
	assert.equal(at("--model"), "claude-sonnet-5-5");
	assert.equal(at("--tools"), "Agent,Read,Grep,Glob");
	assert.equal(at("--max-turns"), "60");

	const agents = JSON.parse(work.files["/runs/r1/agents.json"]);
	assert.deepStrictEqual(Object.keys(agents), [
		"orchestrator",
		"work-1",
		"work-2",
		"work-3",
	]);
	assert.deepStrictEqual(agents.orchestrator.tools, [
		"Agent(work-1, work-2, work-3)",
		"Read",
		"Grep",
		"Glob",
	]);
	const { prompt, ...worker } = agents["work-3"];
	assert.deepStrictEqual(worker, {
		description: "Package c (backend)",
		model: "claude-sonnet-5-5",
		tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
		maxTurns: 40,
	});
	for (const part of ["Package c", "backend", "src/c.ts", "complexity 3/5"])
		assert.ok(prompt.includes(part), part);

	const order = agents.orchestrator.prompt;
	assert.ok(!work.argv.includes("--append-system-prompt-file"));
	assert.ok(order.includes("work-1 (Package a) can start right away"));
	assert.ok(
		order.includes(
			"work-3 (Package c) starts once work-1, work-2 have succeeded",
		),
	);
});

test("an agent on a non-Anthropic model is refused, naming agent and model", () => {
	const setup = setupOf([pkg("pay", 2)], {
		tiers: { ...models, light: "openai:gpt-5-mini" },
	});
	assert.throws(
		() => planRun(setup, opts),
		/work-1 uses openai:gpt-5-mini.*Anthropic models only/,
	);
});

test("tier-only runs one worker at the work stage's highest tier and nothing else", () => {
	const setup = setupOf([pkg("a", 2), pkg("b", 5, ["a"])], { risk: 4 });
	const plan = planRun(setup, { ...opts, tierOnly: true });
	assert.equal(plan.length, 1);
	const [work] = plan;
	assert.equal(work.stage, "work");
	const at = (flag: string) => work.argv[work.argv.indexOf(flag) + 1];
	// The complexity-5 worker is strong; the frontier advisor and strong reviewer do not count.
	assert.equal(at("--model"), "claude-opus-5-5");
	assert.equal(at("--tools"), "Read,Grep,Glob,Edit,Write,Bash");
	assert.equal(at("--max-turns"), "40");
	const prompt = work.files[at("--append-system-prompt-file")];
	for (const part of ["Package a", "Package b"])
		assert.ok(prompt.includes(part), part);
	assert.ok(!prompt.includes("summaries"));
});

test("tier-only on a solo complexity-1 setup runs the light model", () => {
	const [work] = planRun(setupOf([pkg("pay", 1)]), { ...opts, tierOnly: true });
	assert.equal(work.argv[work.argv.indexOf("--model") + 1], "claude-haiku-5-5");
});

test("tier-only on a parallel setup counts the orchestrator", () => {
	const setup = setupOf([pkg("a", 1), pkg("b", 1)], { risk: 4 });
	const [work] = planRun(setup, { ...opts, tierOnly: true });
	assert.equal(work.argv[work.argv.indexOf("--model") + 1], "claude-opus-5-5");
});

test("a dependency cycle inside one wave does not make workers wait on each other", () => {
	const setup = setupOf([pkg("a", 2, ["b"]), pkg("b", 2, ["a"])]);
	assert.equal(setup.setup.waves, 1);
	const [work] = planRun(setup, opts);
	const order = JSON.parse(work.files["/runs/r1/agents.json"]).orchestrator
		.prompt as string;
	assert.ok(order?.includes("work-1 (Package a) can start right away"));
	assert.ok(order?.includes("work-2 (Package b) can start right away"));
});

test("an orchestrate step, not the pattern, makes work one orchestrator process", () => {
	const setup = setupOf([pkg("a", 2), pkg("b", 2)]);
	setup.setup.steps = setup.setup.steps.filter(
		(s) => s.stage !== "orchestrate",
	);
	assert.deepStrictEqual(
		planRun(setup, opts).map((p) => p.agent),
		["work-1", "work-2", "test-1", "review-1"],
	);
});

test("a setup the executor cannot run is refused with a clear error", () => {
	const empty = setupOf([pkg("a", 2), pkg("b", 2)]);
	for (const s of empty.setup.steps) s.agents = [];
	assert.throws(() => planRun(empty, opts), /no agents/);
	assert.throws(() => planRun(empty, { ...opts, tierOnly: true }), /no agents/);

	const reviewOnly = setupOf([pkg("pay", 2)]);
	reviewOnly.setup.steps = reviewOnly.setup.steps.filter(
		(s) => s.stage === "review",
	);
	assert.throws(
		() => planRun(reviewOnly, { ...opts, tierOnly: true }),
		/no work agents/,
	);

	const noOrchestrator = setupOf([pkg("a", 2), pkg("b", 2)]);
	const step = noOrchestrator.setup.steps.find(
		(s) => s.stage === "orchestrate",
	);
	if (step) step.agents = [];
	assert.throws(
		() => planRun(noOrchestrator, opts),
		/orchestrate step has no agent/,
	);

	const noWorkers = setupOf([pkg("a", 2), pkg("b", 2)]);
	noWorkers.setup.steps = noWorkers.setup.steps.filter(
		(s) => s.stage !== "work",
	);
	assert.throws(
		() => planRun(noWorkers, opts),
		/orchestrator orchestrate-1 has no workers/,
	);
});

test("each process carries its run, stage, agent and setup hash for the trace", () => {
	const plan = planRun(setupOf([pkg("pay", 2)]), {
		...opts,
		runDir: "/x/.orca/runs/2026-12-05T10:00",
	});
	assert.equal(
		plan[0].env.OTEL_RESOURCE_ATTRIBUTES,
		"orca.run_id=2026-12-05T10%3A00,orca.stage=work,orca.agent_id=work-1,orca.setup_hash=h1",
	);
	assert.ok(!("CLAUDE_CODE_OAUTH_TOKEN" in plan[0].env));
});
