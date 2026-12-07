import { createFileRoute } from "@tanstack/react-router";
import { ChevronDown, Network, ScrollText } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { buildGraph, TICKET, type Triage } from "../components/graph";
import { ResultView } from "../components/ResultView";
import { TriageCanvas } from "../components/TriageCanvas";

export const Route = createFileRoute("/")({ component: Home });

// A hand-edited or cut link must not take the page down.
const decodeHash = (s: string) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return undefined;
	}
};

// What `orca ui` lists: the repo's saved setups, newest first; the id is the file name without .json.
type List = {
	repo: string;
	setups: { id: string; title: string; score: number }[];
};

function Home() {
	const [list, setList] = useState<List>();
	// The setup on screen, with the id it was loaded for, so a stale one is never shown for another ticket.
	const [loaded, setLoaded] = useState<{ id: string; t: Triage }>();
	// What is shown: a ticket (none = the newest) and what is selected in it, an agent id or a rule. The URL hash carries it, so a view can be linked.
	const [shown, setShown] = useState(() => {
		const [run, key] =
			typeof window === "undefined" ? [] : location.hash.slice(1).split("/");
		return {
			run: run || undefined,
			key: key ? decodeHash(key) : undefined,
		};
	});
	// The reasoning is the default view; the graph of the chain is one click away.
	const [graph, setGraph] = useState(false);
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

	// A triage made with /orca in the terminal shows up within 3 s while the tab is visible.
	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return;
			fetch("/api/setups")
				.then((r) => (r.ok ? (r.json() as Promise<List>) : undefined))
				.then((l) => l && setList(l))
				.catch(() => {});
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
		fetch(`/api/setups/${encodeURIComponent(ticketId)}`)
			.then((r) => (r.ok ? (r.json() as Promise<Triage>) : undefined))
			.then((t) => live && t && setLoaded({ id: ticketId, t }))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [ticketId]);
	const t = loaded && loaded.id === ticketId ? loaded.t : undefined;
	// Another ticket, including a new result from the terminal, opens on its reasoning even when the graph was open.
	useEffect(() => {
		if (ticketId) setGraph(false);
	}, [ticketId]);

	// The canvas names its nodes by position; the selection names the agent.
	const nodes = t ? buildGraph(t.setup.steps, t.assessment.packages).nodes : [];
	const node = nodes.find((n) => n.agent && n.agent.id === shown.key);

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
						selected={shown.key}
						focusOnOpen={fromGraph}
						onSelect={(key) => show(ticket.id, key)}
					/>
				</main>
			) : (
				<div className="canvas grid place-items-center p-6">
					<p className="max-w-[40ch] text-center text-[var(--muted)]">
						{!list
							? "Loading the triaged tickets…"
							: ticket
								? "Loading the setup…"
								: `No triages for ${list.repo} yet. Run /orca with a ticket in Claude Code, and it shows up here.`}
					</p>
				</div>
			)}

			<header ref={bar} className="window bar">
				<h1 className="text-lg font-extrabold tracking-tight">Agent triage</h1>
				<div className="mt-2 flex flex-wrap items-center gap-2">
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
							{graph ? "Show reasoning" : "Open graph"}
						</button>
					)}
				</div>
			</header>
		</div>
	);
}
