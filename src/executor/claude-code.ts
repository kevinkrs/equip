import { basename, join, resolve } from "node:path";
import { modelName } from "#/lib/model";
import { type Agent, type Setup, Tier } from "#/lib/setup";

const READ = ["Read", "Grep", "Glob"];
const WRITE = [...READ, "Edit", "Write", "Bash"];
// Tools and turn budget per role. The orchestrator's definition narrows Agent to its own workers.
const ROLES: Record<string, { tools: string[]; maxTurns: number }> = {
	clarifier: { tools: READ, maxTurns: 10 },
	advisor: { tools: READ, maxTurns: 15 },
	orchestrator: { tools: ["Agent", ...READ], maxTurns: 60 },
	worker: { tools: WRITE, maxTurns: 40 },
	tester: { tools: WRITE, maxTurns: 30 },
	"end-to-end tester": { tools: WRITE, maxTurns: 30 },
	reviewer: { tools: READ, maxTurns: 15 },
	"security reviewer": { tools: READ, maxTurns: 15 },
};

export type Process = {
	stage: string;
	agent: string;
	cwd: string;
	// Arguments after the claude binary.
	argv: string[];
	// The complete environment. The runner adds only PATH, HOME and the auth token, and never merges process.env.
	env: Record<string, string>;
	// The ticket, piped in as the task: it is untrusted, so it never goes into a system prompt.
	stdin: string;
	// Path to content, written by the runner before it starts the process.
	files: Record<string, string>;
};

type Options = {
	repo: string;
	// .orca/runs/<run id>, relative to the repo or absolute.
	runDir: string;
	// A fresh directory outside the repo (an OS temp dir); each process gets its own Claude config dir in it.
	configRoot: string;
	// sha256 of the setup file as read by the runner.
	setupHash: string;
	// D-024: one worker at the work stage's highest tier, no other stages.
	tierOnly?: boolean;
};

const roleOf = (a: Agent) => {
	const role = ROLES[a.role];
	if (!role) throw new Error(`agent ${a.id} has unknown role ${a.role}`);
	return role;
};

// Claude Code runs Anthropic models only; other providers are out of scope for this adapter.
const claudeModel = (a: Agent) => {
	if (!a.model.startsWith("anthropic:"))
		throw new Error(
			`agent ${a.id} uses ${a.model}: the Claude Code adapter runs Anthropic models only`,
		);
	return modelName(a.model);
};

const brief = (setup: Setup, a: Agent) =>
	[
		`You are ${a.id}, the ${a.role}. You ${a.does}.`,
		`Why you are here: ${a.because}.`,
		...setup.assessment.packages
			.filter((p) => a.packages.includes(p.id))
			.map(
				(p) =>
					`Package ${p.id}: ${p.name} (${p.area}). Likely paths: ${p.paths.join(", ") || "unknown"}.`,
			),
	].join("\n");

export function planRun(setup: Setup, opts: Options): Process[] {
	const { repo } = opts;
	const runDir = resolve(repo, opts.runDir);
	const ticket = `# Ticket: ${setup.ticket.title}\n\n${setup.ticket.text}\n`;
	const processes: Process[] = [];
	const earlier = () =>
		processes.length
			? `\nThe earlier stages' result summaries and the diff are in ${join(runDir, "summaries")}/.`
			: "";

	// prompt: the system prompt appended from a file; null when an --agents definition carries it.
	const planFor = (stage: string, a: Agent, prompt: string | null): Process => {
		const role = roleOf(a);
		const promptFile = join(runDir, "prompts", `${a.id}.md`);
		const settingsFile = join(runDir, "settings", `${a.id}.json`);
		const files: Record<string, string> = {
			// dontAsk denies whatever is not allowed here, so -p never waits on a prompt.
			[settingsFile]: `${JSON.stringify({ permissions: { allow: role.tools } }, null, 2)}\n`,
		};
		if (prompt !== null) files[promptFile] = `${prompt}${earlier()}\n`;
		return {
			stage,
			agent: a.id,
			cwd: repo,
			argv: [
				"-p",
				"--output-format",
				"json",
				"--model",
				claudeModel(a),
				"--tools",
				role.tools.join(","),
				"--max-turns",
				String(role.maxTurns),
				"--settings",
				settingsFile,
				// Drops user and local settings, CLAUDE.local.md included.
				"--setting-sources",
				"project",
				"--strict-mcp-config",
				"--permission-mode",
				"dontAsk",
				...(prompt === null ? [] : ["--append-system-prompt-file", promptFile]),
			],
			env: {
				CLAUDE_CONFIG_DIR: join(opts.configRoot, a.id),
				CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
				OTEL_RESOURCE_ATTRIBUTES: Object.entries({
					"orca.run_id": basename(runDir),
					"orca.stage": stage,
					"orca.agent_id": a.id,
					"orca.setup_hash": opts.setupHash,
				})
					.map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
					.join(","),
			},
			stdin: ticket,
			files,
		};
	};

	const steps = setup.setup.steps;
	if (!steps.some((s) => s.agents.length))
		throw new Error("the setup has no agents to run");
	const workSteps = steps.filter((s) => s.stage === "work");
	const orchestrate = steps.find((s) => s.stage === "orchestrate");

	if (opts.tierOnly) {
		const work = [
			...(orchestrate?.agents ?? []),
			...workSteps.flatMap((s) => s.agents),
		];
		if (!work.length) throw new Error("the setup has no work agents");
		const top = work.reduce((a, b) =>
			Tier.options.indexOf(b.tier) > Tier.options.indexOf(a.tier) ? b : a,
		);
		const a: Agent = {
			id: "tier-only",
			rule: "D-024-tier-only",
			role: "worker",
			tier: top.tier,
			model: top.model,
			does: "do the whole ticket on your own",
			because: `the tier-only arm runs the whole ticket on the work stage's highest tier, ${top.tier}`,
			packages: setup.assessment.packages.map((p) => p.id),
		};
		return [planFor("work", a, brief(setup, a))];
	}

	for (const step of steps) {
		if (step.stage === "work" && orchestrate) continue;
		if (step !== orchestrate) {
			for (const a of step.agents)
				processes.push(planFor(step.stage, a, brief(setup, a)));
			continue;
		}
		// The orchestrate step and the work waves become one work process, run by the orchestrator.
		const orchestrator = step.agents[0];
		if (!orchestrator) throw new Error("the orchestrate step has no agent");
		const workers = workSteps.flatMap((s) => s.agents);
		if (!workers.length)
			throw new Error(`orchestrator ${orchestrator.id} has no workers`);
		// A worker waits only for workers of earlier waves, so a cycle inside one wave cannot deadlock.
		const order = workSteps.flatMap((wave, i) => {
			const earlier = workSteps.slice(0, i).flatMap((s) => s.agents);
			return wave.agents.map((w) => {
				const deps = setup.assessment.packages
					.filter((p) => w.packages.includes(p.id))
					.flatMap((p) => p.dependsOn);
				const after = earlier
					.filter((e) => e.packages.some((p) => deps.includes(p)))
					.map((e) => e.id);
				return after.length
					? `- ${w.id} (${w.title}) starts once ${after.join(", ")} have succeeded.`
					: `- ${w.id} (${w.title}) can start right away.`;
			});
		});
		const definition = (a: Agent, prompt: string) => ({
			description: a.does,
			prompt,
			model: claudeModel(a),
			tools: roleOf(a).tools.map((t) =>
				t === "Agent" ? `Agent(${workers.map((w) => w.id).join(", ")})` : t,
			),
			maxTurns: roleOf(a).maxTurns,
		});
		const agentsFile = join(runDir, "agents.json");
		const work = planFor("work", orchestrator, null);
		work.argv.push("--agent", "orchestrator", "--agents", agentsFile);
		work.files[agentsFile] = `${JSON.stringify(
			{
				orchestrator: definition(
					orchestrator,
					`${brief(setup, orchestrator)}\n\nRun your workers in this order. A worker whose dependency failed is skipped.\n${order.join("\n")}${earlier()}`,
				),
				...Object.fromEntries(
					workers.map((w) => [w.id, definition(w, brief(setup, w))]),
				),
			},
			null,
			2,
		)}\n`;
		processes.push(work);
	}
	return processes;
}
