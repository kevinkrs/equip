import { decisionsFor, type GraphNode, type Triage } from "./graph";
import { HEAT } from "./TriageCanvas";

const PATTERN = {
	solo: "Solo: one agent does the work",
	pipeline: "Pipeline: one agent works through the packages in order",
	parallel: "Parallel: an orchestrator runs subagents",
};

// The ruleset writes its reasons as sentence fragments.
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => cap(s) + (/[.!?]$/.test(s) ? "" : ".");

function Decision({
	d,
	reason = true,
}: {
	d: Triage["decisions"][number];
	reason?: boolean;
}) {
	return (
		<li>
			<p>
				<span className="rule mr-2">{d.rule}</span>
				<span className="font-semibold">{cap(d.decision)}</span>
			</p>
			{reason && (
				<p className="mt-1 text-[var(--muted)]">{sentence(d.because)}</p>
			)}
			{d.lighterIf && (
				<p className="mt-1 text-[var(--muted)]">
					<span className="font-semibold text-[var(--text)]">Lighter if: </span>
					{d.lighterIf}.
				</p>
			)}
		</li>
	);
}

export function AgentDetail({ t, node }: { t: Triage; node: GraphNode }) {
	const { agent, step } = node;
	if (!agent || !step) return null;
	const rules = decisionsFor(t, agent);
	const byId = new Map(t.assessment.packages.map((p) => [p.id, p]));
	// In the agent's order, which is the order a pipeline works through them.
	const packages = agent.packages.flatMap((id) => byId.get(id) ?? []);

	return (
		<div data-tier={agent.tier}>
			<h2 className="text-xl font-bold text-balance first-letter:uppercase">
				{agent.title ?? agent.role}
			</h2>
			<p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
				<span className="model">{agent.model}</span>
				<span className="text-[var(--muted)]">
					{agent.tier} tier, {agent.role} in "{step.label}"
				</span>
			</p>

			<section className="detail-section">
				<h3>Role in the implementation</h3>
				<p>{sentence(agent.does)}</p>
			</section>

			<section className="detail-section">
				<h3>Why it is here</h3>
				<p>{sentence(agent.because)}</p>
			</section>

			{rules.length > 0 && (
				<section className="detail-section">
					<h3>The rule behind it</h3>
					<ul className="space-y-3">
						{rules.map((d) => (
							<Decision key={d.rule} d={d} reason={false} />
						))}
					</ul>
					{rules.every((d) => !d.lighterIf) && (
						<p className="mt-2 text-[var(--muted)]">
							The ruleset names nothing that would make this lighter.
						</p>
					)}
				</section>
			)}

			{packages.length > 0 && (
				<section className="detail-section">
					<h3>
						{packages.length > 1
							? `${packages.length} work packages, in order`
							: "Work package"}
					</h3>
					<ul className="space-y-3">
						{packages.map((p) => (
							<li key={p.id} className="package">
								<p className="flex flex-wrap items-baseline justify-between gap-x-3">
									<span className="font-semibold">{p.name}</span>
									<span className="text-[var(--muted)] tabular-nums">
										{p.area.replace("_", " ")}, complexity {p.complexity}/5
									</span>
								</p>
								{p.reason && (
									<p className="mt-1 text-[var(--muted)]">{p.reason}</p>
								)}
								<p className="mt-1 text-[var(--muted)] tabular-nums">
									About {p.files} file{p.files === 1 ? "" : "s"}, about{" "}
									{p.humanHours} h for a developer
									{p.paths.length ? `, in ${p.paths.join(", ")}` : ""}
								</p>
								<p className="mt-1 text-[var(--muted)]">
									{p.dependsOn.length
										? `Depends on: ${p.dependsOn.map((d) => byId.get(d)?.name ?? d).join(", ")}`
										: "Depends on nothing, can start right away"}
								</p>
							</li>
						))}
					</ul>
				</section>
			)}
		</div>
	);
}

export function TicketOverview({ t }: { t: Triage }) {
	const { hardness, setup, assessment } = t;
	const heat = HEAT[hardness.score - 1];
	return (
		<div>
			<h2 className="text-xl font-bold text-balance">{t.ticket.title}</h2>

			<div className="mt-4" style={{ "--heat": heat } as React.CSSProperties}>
				<p className="font-bold">
					Hardness {hardness.score}/5,{" "}
					<span style={{ color: heat }}>{hardness.label}</span>
				</p>
				<div className="meter my-2" aria-hidden="true">
					{[1, 2, 3, 4, 5].map((n) => (
						<i key={n} data-on={n <= hardness.score ? "" : undefined} />
					))}
				</div>
				<p className="text-sm text-[var(--muted)]">
					Driven by {hardness.drivenBy.join(", ")}
				</p>
			</div>

			<dl className="mt-4 space-y-3 text-sm">
				<div>
					<dt className="font-bold">Risk {assessment.risk.score}/5</dt>
					<dd className="text-[var(--muted)]">{assessment.risk.reason}</dd>
				</div>
				<div>
					<dt className="font-bold">Clarity {assessment.clarity.score}/5</dt>
					<dd className="text-[var(--muted)]">{assessment.clarity.reason}</dd>
				</div>
			</dl>

			<section className="detail-section">
				<h3>The setup</h3>
				<p className="font-semibold text-[var(--accent)]">
					{PATTERN[setup.pattern]}
				</p>
				<p className="mt-1 text-[var(--muted)]">{sentence(setup.summary)}</p>
			</section>

			<section className="detail-section">
				<h3>Why this setup</h3>
				<ul className="space-y-4">
					{t.decisions.map((d) => (
						<Decision key={d.rule} d={d} />
					))}
				</ul>
			</section>
		</div>
	);
}
