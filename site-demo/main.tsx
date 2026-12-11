// The site's hero demo: the app's own canvas and reasoning view, rendered from one real saved setup.
// Built into site/demo/ by `bunx vite build --config site-demo/vite.config.ts`; the output is committed.
import { Network, ScrollText } from "lucide-react";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { buildGraph, TICKET, type Triage } from "../src/components/graph";
import { ResultView, TriageMeta } from "../src/components/ResultView";
import { TriageCanvas } from "../src/components/TriageCanvas";
import { Setup } from "../src/lib/setup";
import "../src/styles.css";
import fixture from "./actual-8878.json";

// Epic B rep 1 of the session triage run 2026-12-08T10-40-02-651Z, its assessment unchanged and replayed through
// ruleset 7.1 with `equip plan` (same steps and models as under 7). Parsing proves it is a real setup.
const t: Triage = Setup.parse(fixture);
const TITLE = 'actual #8878 · Add an "is between" operator for dates and amounts';

function Demo() {
	const [graph, setGraph] = useState(true);
	const [key, setKey] = useState<string>();
	const [fromGraph, setFromGraph] = useState(false);
	const nodes = buildGraph(t.setup.steps, t.assessment.packages).nodes;
	const node = nodes.find((n) => n.agent && n.agent.id === key);

	// Space the floating bar covers, kept free for the canvas and the reasoning.
	const bar = useRef<HTMLElement>(null);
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
			{graph ? (
				<TriageCanvas
					t={t}
					inset={inset}
					selected={node ? node.id : TICKET}
					onSelect={(id) => {
						// As in the app: an agent node opens the reasoning at that agent.
						const picked = nodes.find((n) => n.id === id)?.agent;
						if (picked) setKey(picked.id);
						setFromGraph(true);
						setGraph(false);
					}}
				/>
			) : (
				<main className="result-scroll" style={{ top: inset.top }}>
					<ResultView
						t={t}
						selected={key}
						focusOnOpen={fromGraph}
						onSelect={setKey}
						handoff={false}
					/>
				</main>
			)}
			<header ref={bar} className="window bar">
				<h1 className="text-base font-extrabold tracking-tight">{TITLE}</h1>
				<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
					<button
						type="button"
						className="control flex items-center gap-2 px-3 py-1.5 text-sm"
						onClick={() => {
							setFromGraph(false);
							setGraph(!graph);
						}}
					>
						{graph ? (
							<ScrollText size={16} aria-hidden="true" />
						) : (
							<Network size={16} aria-hidden="true" />
						)}
						{graph ? "Show reasoning" : "Show graph"}
					</button>
					{graph && (
						<span className="text-sm text-[var(--muted)]">
							Click a step to see the rule behind it.
						</span>
					)}
				</div>
				<div className="mt-2">
					<TriageMeta t={t} />
				</div>
			</header>
		</div>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<Demo />
	</StrictMode>,
);
