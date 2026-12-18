import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import type { Agent, Triage } from "./graph";
import { modelLabel } from "./graph";
import { Handoff } from "./Handoff";

// The ruleset writes its reasons as sentence fragments.
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => cap(s) + (/[.!?]$/.test(s) ? "" : ".");
const tokens = (n: number) =>
	n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

// A session triage stores 0 tokens and 0 s because Equip can't see the session's usage: that 0 means unknown.
export function TriageMeta({ t }: { t: Triage }) {
	return (
		<p className="cost">
			Triage <b>{modelLabel(t.triage.model)}</b>
			{t.triage.harness === "session" ? (
				" in your session · tokens and cost unknown"
			) : (
				<>
					{" "}
					· <b>{tokens(t.triage.inputTokens + t.triage.outputTokens)}</b> tokens
					· <b>{t.triage.seconds.toFixed(1)} s</b>
				</>
			)}{" "}
			· ruleset <b>v{t.ruleset}</b>
		</p>
	);
}

// One or two agents fill no three columns: the rules fold away.
export const isCompact = (t: Pick<Triage, "setup">) =>
	t.setup.steps.reduce((n, s) => n + s.agents.length, 0) <= 2;

// Stored rows are not trusted (anyone can send one): only an https link, and "Asana" only for Asana's own host.
export function ticketLink(ticket: Triage["ticket"]) {
	let url: URL;
	try {
		url = new URL(ticket.url ?? "");
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:") return undefined;
	const asana = ticket.source === "asana" && url.hostname === "app.asana.com";
	return { href: url.href, label: asana ? "Open in Asana" : "Open the ticket" };
}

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
	if (hardness.score === 1) return "Hardness 1 is the lowest level.";
	if (!hardness.lighter.length)
		return `The ruleset names no target that would bring hardness below ${hardness.score}.`;
	const of = (driver: string) => (driver === "work packages" ? "" : "/5");
	return `Hardness drops to ${hardness.score - 1} only when ${hardness.lighter
		.map(
			(l) =>
				`${l.driver} goes from ${l.now}${of(l.driver)} to ${l.target}${of(l.driver)}`,
		)
		.join(", and ")}.`;
}

// A selection is an agent id (work-2) or a rule (rule:S2-standard-worker); the URL hash carries it.
// A key that names neither, such as an old canvas link, selects nothing.
const RULE = "rule:";
export function resolveSelection(
	t: Pick<Triage, "setup" | "decisions">,
	key?: string,
) {
	const agents = t.setup.steps.flatMap((s) => s.agents);
	const agent = agents.find((a) => a.id === key);
	const named = key?.startsWith(RULE) ? key.slice(RULE.length) : undefined;
	const rule =
		agent?.rule ??
		(t.decisions.some((d) => d.rule === named) ? named : undefined);
	// Narrow screens hide the other agents only when the selection placed at least one.
	return { agent, rule, narrow: agents.some((a) => a.rule === rule) };
}

// At hardness 1 there is no lighter level, and every driver sits at 1.
export function driverRows(t: Pick<Triage, "assessment" | "hardness">) {
	const { assessment, hardness } = t;
	const atScore = new Set<string>(hardness.lighter.map((l) => l.driver));
	const hardest = assessment.packages.reduce((a, b) =>
		b.complexity > a.complexity ? b : a,
	);
	const rows: { driver: string; value: string; why?: string }[] = [
		{
			driver: "risk",
			value: `${assessment.risk.score}/5`,
			why: assessment.risk.reason,
		},
		{
			driver: "clarity",
			value: `${assessment.clarity.score}/5`,
			why: assessment.clarity.reason,
		},
		{
			driver: "hardest package",
			value: `${hardest.complexity}/5`,
			why: hardest.name,
		},
		{ driver: "work packages", value: String(assessment.packages.length) },
	];
	return rows.map((r) => ({
		...r,
		sets: hardness.score === 1 || atScore.has(r.driver),
	}));
}

export function ResultView({
	t,
	selected,
	focusOnOpen = false,
	onSelect,
	handoff = true,
}: {
	t: Triage;
	selected?: string;
	focusOnOpen?: boolean;
	onSelect: (key?: string) => void;
	// The site's demo has no server to build the command.
	handoff?: boolean;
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
	const { agent, rule, narrow } = resolveSelection(t, selected);
	const byId = new Map(assessment.packages.map((p) => [p.id, p]));
	// Opened on a selection (a link, or back from the graph): bring its row into view and give it focus.
	// Back from the graph with nothing selected, focus lands on the verdict instead of the page body.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once, when the view opens
	useEffect(() => {
		const target = agent
			? document.getElementById(`agent-${agent.id}`)
			: rule
				? document.getElementById(`rule-${rule}`)
				: focusOnOpen
					? document.getElementById("verdict-title")
					: null;
		// Scroll only the result pane: scrollIntoView would also scroll the page around the site's demo iframe.
		const box = target?.closest(".result-scroll");
		if (box && target) {
			const b = box.getBoundingClientRect();
			const r = target.getBoundingClientRect();
			box.scrollTop += r.top - b.top - (b.height - r.height) / 2;
		}
		target?.focus({ preventScroll: true });
	}, []);
	const agents = setup.steps.flatMap((s) => s.agents);
	const groups = rulesByStage(t);
	const compact = isCompact(t);
	const link = ticketLink(t.ticket);
	// Folded rules open whenever a rule is selected (a link, or an agent's rule), so its row and "Lighter if" show.
	const [rulesOpen, setRulesOpen] = useState(!!rule);
	useEffect(() => {
		if (rule) setRulesOpen(true);
	}, [rule]);

	const ruleList = groups.map((g) => (
		<div key={g.stage} className="group">
			<h4>{cap(g.stage.replace("-", " "))}</h4>
			{g.decisions.map((d) => {
				const on = d.rule === rule;
				return (
					<button
						key={d.rule}
						id={`rule-${d.rule}`}
						type="button"
						className="row"
						aria-pressed={on}
						data-dim={rule && !on ? "" : undefined}
						onClick={() => onSelect(on ? undefined : `${RULE}${d.rule}`)}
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
	));
	const head = (
		<>
			Rules that fired:{" "}
			<span>
				{t.decisions.length}, ruleset v{t.ruleset}
			</span>
		</>
	);
	const rules = compact ? (
		<details
			className="chain-col rules-fold"
			aria-labelledby="h-rules"
			open={rulesOpen}
			onToggle={(e) => setRulesOpen(e.currentTarget.open)}
		>
			<summary id="h-rules" className="col-head">
				{head}
			</summary>
			{ruleList}
		</details>
	) : (
		<section className="chain-col" aria-labelledby="h-rules">
			<h3 id="h-rules" className="col-head">
				{head}
			</h3>
			{ruleList}
		</section>
	);

	return (
		<div className="result" data-selected={narrow ? "" : undefined}>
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
						{cap(hardness.label)} · {setup.pattern} setup
					</p>
					<h2 id="verdict-title" tabIndex={-1}>
						{t.ticket.title}
					</h2>
					{link && (
						<a
							className="source"
							href={link.href}
							target="_blank"
							rel="noreferrer"
						>
							{link.label}
							<ExternalLink size={14} aria-hidden="true" />
							<span className="sr-only"> (opens in a new tab)</span>
						</a>
					)}
					<p className="text-[var(--muted)]">{sentence(setup.summary)}</p>
				</div>
				{handoff && <Handoff t={t} />}
				<TriageMeta t={t} />
			</section>

			<div className="chain" data-compact={compact ? "" : undefined}>
				<section className="chain-col" aria-labelledby="h-drivers">
					<h3 id="h-drivers" className="col-head">
						Why it is hard: <span>the worst driver sets it</span>
					</h3>
					<dl className="drivers">
						{driverRows(t).map((d) => (
							<div key={d.driver} data-top={d.sets ? "" : undefined}>
								<dt>
									{cap(d.driver)}
									{d.sets && (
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

				{!compact && rules}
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
									rule={rule}
									byId={byId}
									onSelect={onSelect}
								/>
							))}
						</div>
					))}
				</section>
				{compact && rules}
			</div>
		</div>
	);
}

function AgentRow({
	a,
	on,
	rule,
	byId,
	onSelect,
}: {
	a: Agent;
	on: boolean;
	rule?: string;
	byId: Map<string, Triage["assessment"]["packages"][number]>;
	onSelect: (key?: string) => void;
}) {
	const hit = a.rule === rule;
	const packages = a.packages.flatMap((id) => byId.get(id) ?? []);
	return (
		<div
			className="agent"
			data-tier={a.tier}
			data-hit={hit ? "" : undefined}
			data-dim={rule && !hit ? "" : undefined}
		>
			<button
				id={`agent-${a.id}`}
				type="button"
				className="row agent-row"
				aria-pressed={on}
				aria-label={`${modelLabel(a.model)}, ${a.tier} tier, ${a.title ?? a.role}, rule ${a.rule.split("-")[0]}`}
				onClick={() => onSelect(on ? undefined : a.id)}
			>
				<span className="model">{modelLabel(a.model)}</span>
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
							{p.reason && (
								<p className="text-[var(--muted)]">{sentence(p.reason)}</p>
							)}
							<p className="text-[var(--muted)] tabular-nums">
								About {p.files} file{p.files === 1 ? "" : "s"}, about{" "}
								{p.humanHours} h for a developer
								{p.paths.length ? `, in ${p.paths.join(", ")}` : ""}
							</p>
							<p className="text-[var(--muted)]">
								{p.dependsOn.length
									? `Depends on: ${p.dependsOn.map((d) => byId.get(d)?.name ?? d).join(", ")}`
									: "Depends on nothing, can start right away"}
							</p>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
