import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { ChevronDown, PanelRight, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc } from "../../convex/_generated/dataModel";
import { AgentDetail, TicketOverview } from "../components/DetailPanel";
import { buildGraph, TICKET, type Triage } from "../components/graph";
import { TriageCanvas } from "../components/TriageCanvas";
import { MOCK_TASKS, taskGid, taskUrl } from "../lib/asana";
import { escalate, reply } from "../lib/reply";
import { Setup } from "../lib/setup";

export const Route = createFileRoute("/")({ component: Home });

const nameOf = (input: string) => {
	const gid = taskGid(input.trim());
	return (gid && MOCK_TASKS[gid]?.name) || input;
};

type Ticket = { id: string; name: string; triage?: Triage; failure?: string };

function Home() {
	const messages = useQuery(api.messages.list);
	const [text, setText] = useState("");
	// The ticket being assessed, from the click until the server function returns.
	const [pending, setPending] = useState<string>();
	const [sendError, setSendError] = useState<string>();
	const [flagged, setFlagged] = useState<Record<string, "sent" | "failed">>({});
	// What is shown: a ticket (none = the newest) and a node of its chain. The URL hash carries it, so a view can be linked.
	const [shown, setShown] = useState(() => {
		const [run, node] =
			typeof window === "undefined" ? [] : location.hash.slice(1).split("/");
		return { run: run || undefined, node: node || TICKET };
	});
	// The canvas fills the screen; the bar and the details window float over it, and the chain is fitted into what they leave free.
	const [open, setOpen] = useState(
		() => typeof window !== "undefined" && location.hash.includes("/"),
	);
	const bar = useRef<HTMLElement>(null);
	const details = useRef<HTMLElement>(null);
	const show = (run: string | undefined, node = TICKET) => {
		setShown({ run, node });
		history.replaceState(
			null,
			"",
			run ? `#${run}/${node}` : location.pathname + location.search,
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
				? [{ ...base, name: parsed.data.ticket.title, triage: parsed.data }]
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

	const node =
		t &&
		buildGraph(t.setup.steps, t.assessment.packages).nodes.find(
			(n) => n.id === shown.node && n.agent,
		);
	const traceId = t?.triage.traceId;
	const flag = traceId && flagged[traceId];

	// Space the floating windows cover, kept free when the chain is fitted.
	const [inset, setInset] = useState({ top: 0, right: 0, bottom: 0 });
	const detailsShown = Boolean(t && open);
	useLayoutEffect(() => {
		const measure = () => {
			const top = (bar.current?.getBoundingClientRect().bottom ?? 0) + 8;
			const box = detailsShown && details.current?.getBoundingClientRect();
			// A window docked at the side takes width from the chain, a sheet at the bottom takes height.
			const side = box && box.left > innerWidth / 3;
			const right = box && side ? innerWidth - box.left : 0;
			const bottom = box && !side ? innerHeight - box.top : 0;
			setInset((i) =>
				i.top === top && i.right === right && i.bottom === bottom
					? i
					: { top, right, bottom },
			);
		};
		measure();
		addEventListener("resize", measure);
		return () => removeEventListener("resize", measure);
	}, [detailsShown]);

	return (
		<div className="screen">
			{t && ticket ? (
				<TriageCanvas
					key={ticket.id}
					t={t}
					inset={inset}
					selected={node ? node.id : TICKET}
					onSelect={(id) => {
						show(ticket.id, id);
						setOpen(true);
					}}
				/>
			) : (
				<div className="canvas grid place-items-center p-6">
					{assessing !== undefined ? (
						<output className="assessing">
							<p className="line-clamp-2 font-bold">{assessing}</p>
							<p className="mt-1 text-sm text-[var(--muted)]">
								Assessing the ticket: scoring risk and clarity, splitting the
								work into packages, then applying the ruleset. This takes 4 to 8
								seconds.
							</p>
							<div className="scan mt-4" aria-hidden="true" />
						</output>
					) : ticket?.failure ? (
						<div className="max-w-[46ch] text-center">
							<p className="line-clamp-2 font-bold">{ticket.name}</p>
							<p className="mt-1 text-[var(--danger)]">{ticket.failure}</p>
							<p className="mt-1 text-sm text-[var(--muted)]">
								Check the link or the text and triage it again.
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
							<button
								type="button"
								className="control flex items-center gap-2 px-3 py-1.5 text-sm"
								aria-expanded={open}
								onClick={() => setOpen(!open)}
							>
								<PanelRight size={16} aria-hidden="true" />
								{open ? "Hide details" : "Show details"}
							</button>
							{/* Feedback goes onto the LangSmith trace, so it is only offered for traced runs. */}
							{traceId && (
								<button
									type="button"
									className="control px-3 py-1.5 text-sm"
									disabled={flag === "sent"}
									onClick={() =>
										escalate({ data: traceId }).then(
											() => setFlagged((f) => ({ ...f, [traceId]: "sent" })),
											() => setFlagged((f) => ({ ...f, [traceId]: "failed" })),
										)
									}
								>
									{flag === "sent"
										? "Recorded in LangSmith"
										: flag === "failed"
											? "Not recorded, try again"
											: "Setup was too light"}
								</button>
							)}
						</>
					)}
				</div>
			</header>

			{t && open && (
				<aside
					ref={details}
					className="window details"
					style={{ "--top": `${inset.top}px` } as React.CSSProperties}
					aria-label="Details"
					aria-live="polite"
				>
					<button
						type="button"
						className="close"
						aria-label="Close details"
						onClick={() => setOpen(false)}
					>
						<X size={18} aria-hidden="true" />
					</button>
					{node ? <AgentDetail t={t} node={node} /> : <TicketOverview t={t} />}
				</aside>
			)}
		</div>
	);
}
