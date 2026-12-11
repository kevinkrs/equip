import { createFileRoute } from "@tanstack/react-router";
import { ChevronDown, Network, ScrollText } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	buildGraph,
	TICKET,
	type Triage,
	viewOfHash,
} from "../components/graph";
import { Handoff } from "../components/Handoff";
import { ResultView, TriageMeta } from "../components/ResultView";
import { TriageCanvas } from "../components/TriageCanvas";

export const Route = createFileRoute("/")({ component: Home });

// What `equip ui` lists: the repo's saved setups, newest first; the id is the file name without .json.
type List = {
	repo: string;
	setups: { id: string; title: string; score: number }[];
};

function Home() {
	const [list, setList] = useState<List>();
	// The setup on screen, with the id it was loaded for, so a stale one is never shown for another ticket. No t: it can't be read.
	const [loaded, setLoaded] = useState<{ id: string; t?: Triage }>();
	// What is shown: a ticket (none = the newest) and what is selected in it, an agent id or a rule. The URL hash carries it, so a view can be linked.
	const [shown, setShown] = useState<{ run?: string; key?: string }>(() =>
		viewOfHash(typeof window === "undefined" ? "" : location.hash),
	);
	// Canvas or reasoning: set by the effect below whenever the ticket changes.
	const [graph, setGraph] = useState(true);
	// The list's last refresh failed: the server is gone.
	const [down, setDown] = useState(false);
	// Set when a graph node brings the reasoning back, so focus has a place to land.
	const [fromGraph, setFromGraph] = useState(false);
	// One-shot: the reasoning reads it when it opens (child effects run first), then it is cleared.
	useEffect(() => {
		if (fromGraph) setFromGraph(false);
	}, [fromGraph]);
	const bar = useRef<HTMLElement>(null);
	const show = (run: string | undefined, key?: string) => {
		setShown({ run, key });
		history.replaceState(
			null,
			"",
			run
				? `#${run}${key ? `/${encodeURIComponent(key)}` : ""}`
				: location.pathname + location.search,
		);
	};

	// A triage made with /equip in the terminal shows up within 3 s while the tab is visible.
	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return;
			fetch("/api/setups")
				.then((r) => {
					if (!r.ok) throw new Error(String(r.status));
					return r.json() as Promise<List>;
				})
				.then(
					(l) => {
						setList(l);
						setDown(false);
					},
					() => setDown(true),
				);
		};
		refresh();
		const timer = setInterval(refresh, 3000);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, []);

	const tickets = list?.setups ?? [];
	const ticket = tickets.find((x) => x.id === shown.run) ?? tickets[0];
	const ticketId = ticket?.id;
	useEffect(() => {
		if (!ticketId) return;
		let live = true;
		// Only an answer marks a setup unreadable; a lost server keeps "Loading…" and fetches again when it is back.
		if (down) return;
		fetch(`/api/setups/${encodeURIComponent(ticketId)}`)
			.then((r) => (r.ok ? (r.json() as Promise<Triage>) : undefined))
			.then(
				(t) => live && setLoaded({ id: ticketId, t }),
				() => {},
			);
		return () => {
			live = false;
		};
	}, [ticketId, down]);
	const t = loaded?.id === ticketId ? loaded?.t : undefined;
	const unreadable = !!ticketId && loaded?.id === ticketId && !loaded.t;
	// A stale link's agent belongs to the ticket it named, not to the newest one shown instead.
	const key = shown.run === ticketId ? shown.key : undefined;
	// Another ticket, including a new result from the terminal, opens on the canvas; only a link to one of its agents opens the reasoning.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a change of ticket resets the view, read against the hash at that moment
	useEffect(() => {
		if (ticketId) setGraph(!key);
	}, [ticketId]);

	// The canvas names its nodes by position; the selection names the agent.
	const nodes = t ? buildGraph(t.setup.steps, t.assessment.packages).nodes : [];
	const node = nodes.find((n) => n.agent && n.agent.id === key);

	// Space the floating bar covers, kept free for the reasoning and the fitted chain. The bar grows when the ticket list loads, so it is observed, not only the window.
	const [inset, setInset] = useState({ top: 0, right: 0, bottom: 0 });
	useLayoutEffect(() => {
		const measure = () => {
			const top = (bar.current?.getBoundingClientRect().bottom ?? 0) + 8;
			setInset((i) => (i.top === top ? i : { top, right: 0, bottom: 0 }));
		};
		measure();
		const observer = new ResizeObserver(measure);
		if (bar.current) observer.observe(bar.current);
		addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			removeEventListener("resize", measure);
		};
	}, []);

	return (
		<div className="screen">
			{t && ticket && graph ? (
				<TriageCanvas
					key={ticket.id}
					t={t}
					inset={inset}
					selected={node ? node.id : TICKET}
					onSelect={(id) => {
						// An agent node opens that agent in the reasoning; the ticket node goes back and keeps the selection.
						const picked = nodes.find((n) => n.id === id)?.agent;
						if (picked) show(ticket.id, picked.id);
						setFromGraph(true);
						setGraph(false);
					}}
				/>
			) : t && ticket ? (
				<main className="result-scroll" style={{ top: inset.top }}>
					<ResultView
						key={ticket.id}
						t={t}
						selected={key}
						focusOnOpen={fromGraph}
						onSelect={(key) => show(ticket.id, key)}
					/>
				</main>
			) : (
				<div className="canvas grid place-items-center p-6">
					<p className="max-w-[40ch] text-center text-[var(--muted)]">
						{!list
							? down
								? ""
								: "Loading the triaged tickets…"
							: unreadable
								? "This setup can't be read. It may have been deleted."
								: ticket
									? "Loading the setup…"
									: `No triages for ${list.repo} yet. Run /equip with a ticket in Claude Code, and it shows up here.`}
					</p>
				</div>
			)}

			<header ref={bar} className="window bar">
				<h1 className="text-lg font-extrabold tracking-tight">Agent triage</h1>
				{/* Top-aligned, so the toggle lines up with the copy buttons, not with the middle of buttons plus hint. */}
				<div className="mt-2 flex flex-wrap items-start gap-2">
					{tickets.length > 0 && (
						<label className="relative min-w-0 max-w-full">
							<span className="sr-only">Triaged ticket</span>
							<select
								className="control max-w-full truncate py-1.5 pr-9 pl-3 text-sm font-semibold"
								value={ticket?.id}
								onChange={(e) => show(e.target.value)}
							>
								{tickets.map((x) => (
									<option key={x.id} value={x.id}>
										{x.title} ({x.score}/5)
									</option>
								))}
							</select>
							<ChevronDown
								size={16}
								aria-hidden="true"
								className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[var(--muted)]"
							/>
						</label>
					)}
					{t && (
						<button
							type="button"
							className="control flex items-center gap-2 px-3 py-1.5 text-sm"
							onClick={() => setGraph(!graph)}
						>
							{graph ? (
								<ScrollText size={16} aria-hidden="true" />
							) : (
								<Network size={16} aria-hidden="true" />
							)}
							{graph ? "Show reasoning" : "Show graph"}
						</button>
					)}
					{/* One Handoff on screen: here on the canvas, in the verdict band in the reasoning. */}
					{t && ticket && graph && (
						<Handoff key={ticket.id} t={t} prompt={false} />
					)}
				</div>
				{/* The triage's cost is always on screen; the reasoning shows it in its verdict band. */}
				{t && graph && (
					<div className="mt-2">
						<TriageMeta t={t} />
					</div>
				)}
				{/* Always in the DOM, so a screen reader announces the line when it appears. */}
				<output
					className={
						down ? "mt-2 block text-sm text-[var(--danger)]" : "sr-only"
					}
				>
					{down ? "The Equip UI server stopped. Run equip ui again." : ""}
				</output>
			</header>
		</div>
	);
}
