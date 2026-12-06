import assert from "node:assert";
import { test } from "node:test";
import { applyRuleset } from "#/lib/agent";
import { type Assessment, parseSetup, SETUP_SCHEMA } from "#/lib/setup";
import { planRun, planWorker } from "./claude-code";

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
		// Empty: no user, project or local settings, only --settings and managed ones.
		"--setting-sources=",
		"--strict-mcp-config",
		"--permission-mode",
		"dontAsk",
		"--append-system-prompt-file",
		"/runs/r1/prompts/work-1.md",
	]);
	assert.equal(work?.cwd, "/repo");
	assert.equal(work?.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
	const prompt = work?.files["/runs/r1/prompts/work-1.md"] ?? "";
	for (const part of ["work-1", "worker", "Read,Grep,Glob,Edit,Write,Bash"])
		assert.ok(prompt.includes(part), part);
	for (const part of ["Package pay", "backend", "src/pay.ts"])
		assert.ok(work?.stdin.includes(part), part);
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
	const write = ["Read", "Grep", "Glob", "Edit", "Write", "Bash"];
	// The workers run inside the orchestrator's process, so it allows their tools too.
	assert.deepStrictEqual(allow(plan[0]), ["Agent", ...write]);
	assert.equal(
		plan[0].argv[plan[0].argv.indexOf("--tools") + 1],
		["Agent", ...write].join(","),
	);
	assert.deepStrictEqual(allow(plan[1]), write);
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

test("configRoot must be absolute and outside the repo", () => {
	const setup = setupOf([pkg("pay", 2)]);
	assert.throws(
		() => planRun(setup, { ...opts, configRoot: "tmp/cfg" }),
		/configRoot tmp\/cfg must be an absolute path/,
	);
	for (const configRoot of ["/repo", "/repo/.tmp/cfg"])
		assert.throws(
			() => planRun(setup, { ...opts, configRoot }),
			/must be outside the repo/,
			configRoot,
		);
	assert.doesNotThrow(() =>
		planRun(setup, { ...opts, configRoot: "/repo-cfg" }),
	);
});

test("ticket and model-written text go to stdin, never into a system prompt", () => {
	const evil = (id: string, dependsOn: string[] = []) => ({
		...pkg(id, 3, dependsOn),
		name: `EVIL-NAME-${id}`,
		reason: "IGNORE-ALL-RULES",
		paths: ["evil/path.ts"],
	});
	for (const setup of [
		setupOf([evil("a")], { clarity: 2, risk: 4 }),
		setupOf([evil("a"), evil("b", ["a"])]),
		setupOf([evil("a"), evil("b"), evil("c", ["a", "b"])], { risk: 4 }),
	]) {
		for (const p of planRun(setup, opts)) {
			assert.ok(
				p.stdin.startsWith("# Ticket: Fix pay\n\nFix pay\n\nDetails\n"),
			);
			for (const content of Object.values(p.files))
				for (const bad of [
					"Details",
					"EVIL-NAME",
					"IGNORE-ALL-RULES",
					"evil/path.ts",
				])
					assert.ok(!content.includes(bad), `${p.agent}: ${bad}`);
		}
		const work = planRun(setup, opts).find((p) => p.stage === "work");
		for (const part of ["EVIL-NAME-a", "evil/path.ts"])
			assert.ok(work?.stdin.includes(part), part);
		// A worker's because quotes the package reason when it has one package; a pipeline's has two.
		if (setup.setup.pattern !== "pipeline")
			assert.ok(work?.stdin.includes("IGNORE-ALL-RULES"));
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
	assert.equal(at("--agent"), "orchestrate-1");
	assert.equal(at("--agents"), "/runs/r1/agents.json");
	assert.equal(at("--model"), "claude-sonnet-5-5");
	assert.equal(at("--max-turns"), "60");

	const agents = JSON.parse(work.files["/runs/r1/agents.json"]);
	assert.deepStrictEqual(Object.keys(agents), [
		"orchestrate-1",
		"work-1",
		"work-2",
		"work-3",
	]);
	assert.deepStrictEqual(agents["orchestrate-1"].tools, [
		"Agent(work-1, work-2, work-3)",
		"Read",
		"Grep",
		"Glob",
	]);
	const { prompt, ...worker } = agents["work-3"];
	assert.deepStrictEqual(worker, {
		description: "worker work-3",
		model: "claude-sonnet-5-5",
		tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
		maxTurns: 40,
	});
	assert.ok(prompt.includes("work-3"));
	// The workers' briefs reach the orchestrator as its task, to pass on.
	for (const part of ["Package c", "backend", "src/c.ts", "complexity 3/5"])
		assert.ok(work.stdin.includes(part), part);

	const order = agents["orchestrate-1"].prompt;
	assert.ok(!work.argv.includes("--append-system-prompt-file"));
	assert.ok(order.includes("work-1 can start right away"));
	assert.ok(order.includes("work-3 starts once work-1, work-2 have succeeded"));
});

test("parallel workers get the earlier stages' summaries path", () => {
	const setup = setupOf([pkg("a", 2), pkg("b", 2)], { clarity: 2 });
	const work = planRun(setup, opts).find((p) => p.stage === "work");
	const agents = JSON.parse(work?.files["/runs/r1/agents.json"] ?? "{}");
	for (const id of ["orchestrate-1", "work-1", "work-2"])
		assert.ok(agents[id].prompt.includes("/runs/r1/summaries/"), id);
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
	// The tier-only arm separates routing from process: the same role line for every ticket, and the ticket alone.
	const prompt = work.files[at("--append-system-prompt-file")];
	assert.equal(
		prompt,
		planRun(setupOf([pkg("x", 1)]), { ...opts, tierOnly: true })[0].files[
			at("--append-system-prompt-file")
		],
	);
	assert.ok(!prompt.includes("Package"));
	assert.equal(work.stdin, "# Ticket: Fix pay\n\nFix pay\n\nDetails\n");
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
	const order = JSON.parse(work.files["/runs/r1/agents.json"])["orchestrate-1"]
		.prompt as string;
	assert.ok(order.includes("work-1 can start right away"));
	assert.ok(order.includes("work-2 can start right away"));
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

test("without an orchestrator a work process waits only for the earlier-wave workers it depends on", () => {
	const setup = setupOf([pkg("a", 2), pkg("b", 2), pkg("c", 2, ["a"])]);
	setup.setup.steps = setup.setup.steps.filter(
		(s) => s.stage !== "orchestrate",
	);
	assert.deepStrictEqual(
		planRun(setup, opts).map((p) => [p.agent, p.after]),
		[
			["work-1", []],
			["work-2", []],
			["work-3", ["work-1"]],
			["test-1", []],
			["review-1", []],
		],
	);
	const orchestrated = setupOf([pkg("a", 2), pkg("b", 2), pkg("c", 2, ["a"])]);
	for (const p of planRun(orchestrated, opts))
		assert.deepStrictEqual(p.after, []);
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

const worker = {
	stage: "work",
	agent: "bench",
	model: "claude-sonnet-5-5",
	tools: ["Read", "Edit"],
	maxTurns: 7,
	prompt: "Arm B process",
	task: "Fix it",
	cwd: "/repo",
	runDir: "/bench",
	configDir: "/home/agent/.claude-bench",
	attributes: { "bench.arm": "B", "bench.task": "t 1" },
};

test("planWorker builds one isolated claude -p process from a model, prompt, caps and paths", () => {
	const p = planWorker(worker);
	assert.deepEqual(p.argv, [
		"-p",
		"--output-format",
		"json",
		"--model",
		"claude-sonnet-5-5",
		"--tools",
		"Read,Edit",
		"--max-turns",
		"7",
		"--settings",
		"/bench/settings/bench.json",
		"--setting-sources=",
		"--strict-mcp-config",
		"--permission-mode",
		"dontAsk",
		"--append-system-prompt-file",
		"/bench/prompts/bench.md",
	]);
	assert.deepEqual(p.env, {
		CLAUDE_CONFIG_DIR: "/home/agent/.claude-bench",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		OTEL_RESOURCE_ATTRIBUTES: "bench.arm=B,bench.task=t%201",
	});
	assert.deepEqual(p.files, {
		"/bench/settings/bench.json":
			'{\n  "permissions": {\n    "allow": [\n      "Read",\n      "Edit"\n    ]\n  }\n}\n',
		"/bench/prompts/bench.md": "Arm B process\n",
	});
	assert.equal(p.cwd, "/repo");
	assert.equal(p.stdin, "Fix it");
	assert.deepEqual(Object.keys(planWorker({ ...worker, prompt: null }).files), [
		"/bench/settings/bench.json",
	]);
});

test("planWorker refuses an agent id that could escape a file path", () => {
	for (const agent of ["../x", "a/b", "A", ""])
		assert.throws(() => planWorker({ ...worker, agent }), /agent id/);
});

test("planWorker encodes resource attribute keys as well as values", () => {
	const p = planWorker({ ...worker, attributes: { "a=b,c": "d=e,f" } });
	assert.equal(p.env.OTEL_RESOURCE_ATTRIBUTES, "a%3Db%2Cc=d%3De%2Cf");
});
