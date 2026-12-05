import { basename, join } from "node:path";
import { modelName } from "#/lib/model";
import { type Agent, type Setup, Tier } from "#/lib/setup";

const READ = "Read,Grep,Glob";
const WRITE = "Read,Grep,Glob,Edit,Write,Bash";
// Tools and turn budget per role; the orchestrator also gets Agent() limited to its workers.
const ROLES: Record<string, { tools: string; maxTurns: number }> = {
	clarifier: { tools: READ, maxTurns: 10 },
	advisor: { tools: READ, maxTurns: 15 },
	orchestrator: { tools: READ, maxTurns: 60 },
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
	// Arguments after the claude binary; the runner pipes the task prompt in.
	argv: string[];
	// The runner adds the plan token at run time.
	env: Record<string, string>;
	// Path to content, written by the runner before it starts the process.
	files: Record<string, string>;
};

type Options = {
	repo: string;
	// .orca/runs/<run id>
	runDir: string;
	// sha256 of the setup file as read by the runner.
	setupHash: string;
	// D-024: one worker at the highest tier, no other stages.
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
	const { repo, runDir } = opts;
	const ticket = `# Ticket: ${setup.ticket.title}\n\n${setup.ticket.text}`;
	const processes: Process[] = [];

	const planFor = (stage: string, a: Agent, extra = ""): Process => {
		const role = roleOf(a);
		const promptFile = join(runDir, "prompts", `${a.id}.md`);
		const earlier = processes.length
			? `\nThe earlier stages' result summaries and the diff are in ${join(runDir, "summaries")}/.`
			: "";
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
				role.tools,
				"--max-turns",
				String(role.maxTurns),
				"--append-system-prompt-file",
				promptFile,
			],
			env: {
				CLAUDE_CONFIG_DIR: join(runDir, "claude-config"),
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
			files: {
				[promptFile]: `${brief(setup, a)}${extra}${earlier}\n\n${ticket}\n`,
			},
		};
	};

	const steps = setup.setup.steps;
	if (opts.tierOnly) {
		const agents = steps.flatMap((s) => s.agents);
		const top = agents.reduce((a, b) =>
			Tier.options.indexOf(b.tier) > Tier.options.indexOf(a.tier) ? b : a,
		);
		return [
			planFor("work", {
				id: "tier-only",
				rule: "D-024-tier-only",
				role: "worker",
				tier: top.tier,
				model: top.model,
				does: "do the whole ticket on your own",
				because: `the tier-only arm runs the whole ticket on the setup's highest tier, ${top.tier}`,
				packages: setup.assessment.packages.map((p) => p.id),
			}),
		];
	}
	for (const step of steps) {
		// Parallel: the orchestrate step and the work waves become one work process, run by the orchestrator.
		if (step.stage === "work" && setup.setup.pattern === "parallel") continue;
		if (step.stage !== "orchestrate") {
			for (const a of step.agents) processes.push(planFor(step.stage, a));
			continue;
		}
		const orchestrator = step.agents[0];
		const workers = steps
			.filter((s) => s.stage === "work")
			.flatMap((s) => s.agents);
		const owner = new Map(
			workers.flatMap((w) => w.packages.map((p) => [p, w.id] as const)),
		);
		const order = workers.map((w) => {
			const after = [
				...new Set(
					setup.assessment.packages
						.filter((p) => w.packages.includes(p.id))
						.flatMap((p) => p.dependsOn)
						.flatMap((d) => owner.get(d) ?? []),
				),
			].filter((id) => id !== w.id);
			return after.length
				? `- ${w.id} (${w.title}) starts once ${after.join(", ")} have succeeded.`
				: `- ${w.id} (${w.title}) can start right away.`;
		});
		const agentsFile = join(runDir, "agents.json");
		const definition = (a: Agent, tools: string[]) => ({
			description: a.does,
			prompt: brief(setup, a),
			model: claudeModel(a),
			tools,
			maxTurns: roleOf(a).maxTurns,
		});
		const work = planFor(
			"work",
			orchestrator,
			`\n\nRun your workers in this order. A worker whose dependency failed is skipped.\n${order.join("\n")}`,
		);
		work.argv.push("--agent", "orchestrator", "--agents", agentsFile);
		// --tools takes built-in names only; the orchestrator's definition limits Agent to its workers.
		work.argv[work.argv.indexOf("--tools") + 1] = `Agent,${READ}`;
		work.files[agentsFile] = `${JSON.stringify(
			{
				orchestrator: definition(orchestrator, [
					`Agent(${workers.map((w) => w.id).join(", ")})`,
					...READ.split(","),
				]),
				...Object.fromEntries(
					workers.map((w) => [w.id, definition(w, roleOf(w).tools.split(","))]),
				),
			},
			null,
			2,
		)}\n`;
		processes.push(work);
	}
	return processes;
}
