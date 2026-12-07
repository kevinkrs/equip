import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { ChevronDown, Network, ScrollText } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc } from "../../convex/_generated/dataModel";
import { buildGraph, TICKET, type Triage } from "../components/graph";
import { isCompact, ResultView } from "../components/ResultView";
import { TriageCanvas } from "../components/TriageCanvas";
import { MOCK_TASKS, taskGid, taskUrl } from "../lib/asana";
import { reply } from "../lib/reply";
import { Setup } from "../lib/setup";

export const Route = createFileRoute("/")({ component: Home });

const nameOf = (input: string) => {
	const gid = taskGid(input.trim());
	return (gid && MOCK_TASKS[gid]?.name) || input;
};

// A hand-edited or cut link must not take the page down.
const decodeHash = (s: string) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return undefined;
	}
};

type Ticket = {
	id: string;
	name: string;
	triage?: Triage;
	failure?: string;
	answer?: Doc<"messages">;
};

function Home() {
	const messages = useQuery(api.messages.list);
	const [text, setText] = useState("");
	// The ticket being assessed, from the click until the server function returns.
	const [pending, setPending] = useState<string>();
	const [sendError, setSendError] = useState<string>();
	const markTooLight = useMutation(api.messages.tooLight);
	const [flagFailed, setFlagFailed] = useState<string>();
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

	// Each ticket sent is followed by the agent's answer, once it arrives.
	const runs: { ask: Doc<"messages">; answer?: Doc<"messages"> }[] = [];
	for (const m of messages ?? []) {
		if (m.role === "user") runs.push({ ask: m });
		else if (runs.length) runs[runs.length - 1].answer = m;
	}
	const tickets = [...runs].reverse().flatMap<Ticket>(({ ask, answer }, i) => {
		const base = { id: ask._id as string, name: nameOf(ask.text) };
		if (answer?.triage) {
			const parsed = Setup.safeParse(answer.triage);
			// Results stored before orca.setup/1 have another shape and are left out.
			return parsed.success
				? [
						{
							...base,
							name: parsed.data.ticket.title,
							triage: parsed.data,
							answer,
						},
					]
				: [];
		}
		// Only the newest ticket can still be waiting, and only failures are worth showing without a result.
		if (answer ? !answer.text.startsWith("Triage failed") : i > 0) return [];
		return [{ ...base, failure: answer?.text }];
	});

	const ticket = tickets.find((x) => x.id === shown.run) ?? tickets[0];
	const assessing =
		pending !== undefined && !shown.run
			? nameOf(pending)
			: ticket && !ticket.triage && !ticket.failure
				? ticket.name
				: undefined;
	const t = assessing === undefined ? ticket?.triage : undefined;
	// Another ticket, including a new result from the CLI, opens on its reasoning even when the graph was open.
	const ticketId = ticket?.id;
	useEffect(() => {
		if (ticketId) setGraph(false);
	}, [ticketId]);
	const busy = pending !== undefined;

	const send = async (data: string) => {
		show(undefined);
		setSendError(undefined);
		setPending(data);
		try {
			await reply({ data });
		} catch (e) {
			setSendError(
				`The ticket could not be sent: ${e instanceof Error ? e.message : e}. Try again.`,
			);
		} finally {
			setPending(undefined);
		}
	};

	// The canvas names its nodes by position; the selection names the agent.
	const nodes = t ? buildGraph(t.setup.steps, t.assessment.packages).nodes : [];
	const node = nodes.find((n) => n.agent && n.agent.id === shown.key);
	const answer = t && ticket?.answer;

	// Space the floating bar covers, kept free for the reasoning and the fitted chain. The bar grows when the ticket list loads or an error shows, so it is observed, not only the window.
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
					{assessing !== undefined ? (
						<output className="assessing">
							<p className="line-clamp-2 font-bold">{assessing}</p>
							<p className="mt-1 text-sm text-[var(--muted)]">
								Assessing the ticket: scoring risk and clarity, splitting the
								work into packages, then applying the ruleset.
							</p>
							<div className="scan mt-4" aria-hidden="true" />
						</output>
					) : ticket?.failure ? (
						<div className="max-w-[46ch] text-center">
							<p className="line-clamp-2 font-bold">{ticket.name}</p>
							<p className="mt-1 text-[var(--danger)]">{ticket.failure}</p>
							<p className="mt-1 text-sm text-[var(--muted)]">
								If the error names a setting, fix it in the project's .env.
								Otherwise check the link or the text and triage it again.
							</p>
						</div>
					) : (
						<p className="max-w-[40ch] text-center text-[var(--muted)]">
							{messages
								? "No ticket triaged yet. Paste a link above or pick an example to see its chain of agents."
								: "Loading the triaged tickets…"}
						</p>
					)}
				</div>
			)}

			<header ref={bar} className="window bar">
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
					<h1 className="text-lg font-extrabold tracking-tight">
						Agent triage
					</h1>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (!text.trim() || busy) return;
							send(text);
							setText("");
						}}
						className="flex min-w-[min(100%,16rem)] flex-1 gap-2"
					>
						<input
							value={text}
							onChange={(e) => setText(e.target.value)}
							className="control min-w-0 flex-1 px-4 py-2"
							placeholder="Paste an Asana link or describe the task"
							aria-label="Asana link or task description"
						/>
						<button
							type="submit"
							disabled={busy}
							className="control control-primary px-5 py-2"
						>
							{busy ? "Assessing…" : "Triage"}
						</button>
					</form>
				</div>
				<div className="examples mt-2">
					<span className="text-sm text-[var(--muted)]">Examples</span>
					{Object.entries(MOCK_TASKS).map(([gid, task]) => (
						<button
							key={gid}
							type="button"
							disabled={busy}
							onClick={() => send(taskUrl(gid))}
							className="control px-3 py-1.5 text-sm"
						>
							{task.name}
						</button>
					))}
				</div>
				{sendError && (
					<p role="alert" className="mt-2 text-[var(--danger)]">
						{sendError}
					</p>
				)}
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
										{x.name}
										{x.triage
											? ` (${x.triage.hardness.score}/5)`
											: x.failure
												? " (failed)"
												: " (assessing)"}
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
						<>
							{!isCompact(t) && (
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
							{/* The flag is stored on the triage row; its runId links a tracing backend later. */}
							{answer && (
								<button
									type="button"
									className="control px-3 py-1.5 text-sm"
									disabled={answer.tooLight}
									onClick={() =>
										markTooLight({ id: answer._id }).then(
											() => setFlagFailed(undefined),
											() => setFlagFailed(answer._id),
										)
									}
								>
									{answer.tooLight
										? "Noted"
										: flagFailed === answer._id
											? "Not recorded, try again"
											: "Setup was too light"}
								</button>
							)}
						</>
					)}
				</div>
			</header>
		</div>
	);
}
