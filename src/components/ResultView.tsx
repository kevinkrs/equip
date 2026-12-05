import { useEffect } from "react";
import { modelName } from "../lib/model";
import type { Agent, Triage } from "./graph";

// The ruleset writes its reasons as sentence fragments.
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => cap(s) + (/[.!?]$/.test(s) ? "" : ".");
const tokens = (n: number) =>
	n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

const PATTERN = {
	solo: "solo setup",
	pipeline: "pipeline setup",
	parallel: "parallel setup",
};

// Rules are listed under the stage of the first agent they placed; the pattern rule places none.
export function rulesByStage(t: Pick<Triage, "setup" | "decisions">) {
	const stageOf = new Map<string, string>();
	for (const s of t.setup.steps)
		for (const a of s.agents)
			if (!stageOf.has(a.rule)) stageOf.set(a.rule, s.stage);
	const groups: { stage: string; decisions: Triage["decisions"] }[] = [];
	for (const d of t.decisions) {
		const stage = stageOf.get(d.rule) ?? "pattern";
		const group = groups.find((g) => g.stage === stage);
		if (group) group.decisions.push(d);
		else groups.push({ stage, decisions: [d] });
	}
	return groups;
}

// Built from the ruleset's targets only, never from authored text.
export function lighterText(hardness: {
	score: number;
	lighter: { driver: string; now: number; target: number }[];
}) {
	if (!hardness.lighter.length) return "Hardness 1 is the lowest level.";
	const of = (driver: string) => (driver === "work packages" ? "" : "/5");
	return `Hardness drops to ${hardness.score - 1} only when ${hardness.lighter
		.map(
			(l) =>
				`${l.driver} goes from ${l.now}${of(l.driver)} to ${l.target}${of(l.driver)}`,
		)
		.join(", and ")}.`;
}

// A selection is an agent id (work-2) or a rule (rule:S3-strong-worker); the URL hash carries it.
export const ruleKey = (rule: string) => `rule:${rule}`;

export function ResultView({
	t,
	selected,
	onSelect,
}: {
	t: Triage;
	selected?: string;
	onSelect: (key?: string) => void;
}) {
	const { hardness, assessment, setup } = t;
	// Escape clears the selection from anywhere on the page.
	useEffect(() => {
		if (!selected) return;
		const clear = (e: KeyboardEvent) =>
			e.key === "Escape" && onSelect(undefined);
		addEventListener("keydown", clear);
		return () => removeEventListener("keydown", clear);
	}, [selected, onSelect]);
	const agents = setup.steps.flatMap((s) => s.agents);
	const agent = agents.find((a) => a.id === selected);
	const rule = selected?.startsWith("rule:") ? selected.slice(5) : agent?.rule;
	const byId = new Map(assessment.packages.map((p) => [p.id, p]));

	const groups = rulesByStage(t);

	const hardest = assessment.packages.reduce((a, b) =>
		b.complexity > a.complexity ? b : a,
	);
	const atScore = new Set<string>(hardness.lighter.map((l) => l.driver));
	const drivers = [
		{
			driver: "risk",
			name: "Risk",
			value: `${assessment.risk.score}/5`,
			why: assessment.risk.reason,
		},
		{
			driver: "clarity",
			name: "Clarity",
			value: `${assessment.clarity.score}/5`,
			why: assessment.clarity.reason,
		},
		{
			driver: "hardest package",
			name: "Hardest package",
			value: `${hardest.complexity}/5`,
			why: hardest.name,
		},
		{
			driver: "work packages",
			name: "Work packages",
			value: String(assessment.packages.length),
			why: undefined,
		},
	];

	return (
		<div className="result" data-selected={selected ? "" : undefined}>
			<section className="verdict" aria-labelledby="verdict-title">
				<div className="verdict-score">
					<p className="score">
						{hardness.score}
						<small>/5</small>
					</p>
					<div className="meter" aria-hidden="true">
						{[1, 2, 3, 4, 5].map((n) => (
							<i key={n} data-on={n <= hardness.score ? "" : undefined} />
						))}
					</div>
				</div>
				<div className="verdict-what">
					<p className="verdict-label">
						{cap(hardness.label)} · {PATTERN[setup.pattern]}
					</p>
					<h2 id="verdict-title">{t.ticket.title}</h2>
					<p className="text-[var(--muted)]">{sentence(setup.summary)}</p>
				</div>
				<p className="cost">
					Triage <b>{modelName(t.triage.model)}</b> ·{" "}
					<b>{tokens(t.triage.inputTokens + t.triage.outputTokens)}</b> tokens ·{" "}
					<b>{t.triage.seconds.toFixed(1)} s</b> · ruleset <b>v{t.ruleset}</b>
				</p>
			</section>

			<div className="chain">
				<section className="chain-col" aria-labelledby="h-drivers">
					<h3 id="h-drivers" className="col-head">
						Why it is hard: <span>the worst driver sets it</span>
					</h3>
					<dl className="drivers">
						{drivers.map((d) => (
							<div
								key={d.driver}
								data-top={atScore.has(d.driver) ? "" : undefined}
							>
								<dt>
									{d.name}
									{atScore.has(d.driver) && (
										<span className="sets">sets {hardness.score}/5</span>
									)}
								</dt>
								<dd className="tabular-nums">{d.value}</dd>
								{d.why && <dd className="why">{sentence(d.why)}</dd>}
							</div>
						))}
					</dl>
					<p className="why mt-2">Low clarity makes a ticket harder.</p>

					<div className="lighter-box">
						<h4>What would make it lighter</h4>
						<p>{lighterText(hardness)}</p>
						{t.lighterIf.length > 0 && (
							<>
								<p className="mt-3">The setup gets lighter if:</p>
								<ul>
									{t.lighterIf.map((s) => (
										<li key={s}>{sentence(s)}</li>
									))}
								</ul>
							</>
						)}
					</div>
				</section>

				<section className="chain-col" aria-labelledby="h-rules">
					<h3 id="h-rules" className="col-head">
						Rules that fired:{" "}
						<span>
							{t.decisions.length}, ruleset v{t.ruleset}
						</span>
					</h3>
					{groups.map((g) => (
						<div key={g.stage} className="group">
							<h4>{cap(g.stage)}</h4>
							{g.decisions.map((d) => {
								const on = d.rule === rule;
								return (
									<button
										key={d.rule}
										type="button"
										className="row"
										aria-pressed={on}
										data-dim={rule && !on ? "" : undefined}
										onClick={() => onSelect(on ? undefined : ruleKey(d.rule))}
									>
										<span className="rule">{d.rule}</span>
										<span className="row-title">{cap(d.decision)}</span>
										<span className="row-sub">{sentence(d.because)}</span>
										{on && (
											<span className="row-sub lighter">
												{d.lighterIf ? (
													<>
														<b>Lighter if</b> {d.lighterIf}.
													</>
												) : (
													"The ruleset names nothing that would make this lighter."
												)}
											</span>
										)}
									</button>
								);
							})}
						</div>
					))}
				</section>

				<section className="chain-col agents-col" aria-labelledby="h-agents">
					<h3 id="h-agents" className="col-head">
						The setup: <span>{agents.length} agents</span>
					</h3>
					{setup.steps.map((s) => (
						<div key={`${s.stage}-${s.label}`} className="group">
							<h4>{s.label}</h4>
							{s.agents.map((a) => (
								<AgentRow
									key={a.id}
									a={a}
									on={a.id === agent?.id}
									hit={a.rule === rule}
									dim={Boolean(rule) && a.rule !== rule}
									packages={a.packages.flatMap((id) => byId.get(id) ?? [])}
									names={byId}
									onSelect={onSelect}
								/>
							))}
						</div>
					))}
				</section>
			</div>
		</div>
	);
}

function AgentRow({
	a,
	on,
	hit,
	dim,
	packages,
	names,
	onSelect,
}: {
	a: Agent;
	on: boolean;
	hit: boolean;
	dim: boolean;
	packages: Triage["assessment"]["packages"];
	names: Map<string, { name: string }>;
	onSelect: (key?: string) => void;
}) {
	return (
		<div
			className="agent"
			data-tier={a.tier}
			data-hit={hit ? "" : undefined}
			data-dim={dim ? "" : undefined}
		>
			<button
				type="button"
				className="row agent-row"
				aria-pressed={on}
				aria-label={`${modelName(a.model)}, ${a.tier} tier, ${a.title ?? a.role}`}
				onClick={() => onSelect(on ? undefined : a.id)}
			>
				<span className="model">{modelName(a.model)}</span>
				<span className="row-title">{cap(a.title ?? a.role)}</span>
				<span className="rule">{a.rule.split("-")[0]}</span>
			</button>
			{on && (
				<div className="agent-detail">
					<p>
						<span className="text-[var(--muted)]">
							{cap(a.role)}, {a.tier} tier.{" "}
						</span>
						{sentence(a.does)}
					</p>
					<p className="text-[var(--muted)]">{sentence(a.because)}</p>
					{packages.map((p) => (
						<div key={p.id} className="package">
							<p className="flex flex-wrap items-baseline justify-between gap-x-3">
								<span className="font-semibold">{p.name}</span>
								<span className="text-[var(--muted)] tabular-nums">
									{p.area.replace("_", " ")}, complexity {p.complexity}/5
								</span>
							</p>
							<p className="text-[var(--muted)] tabular-nums">
								About {p.files} file{p.files === 1 ? "" : "s"}, about{" "}
								{p.humanHours} h for a developer
								{p.paths.length ? `, in ${p.paths.join(", ")}` : ""}
							</p>
							<p className="text-[var(--muted)]">
								{p.dependsOn.length
									? `Depends on: ${p.dependsOn.map((d) => names.get(d)?.name ?? d).join(", ")}`
									: "Depends on nothing, can start right away"}
							</p>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
