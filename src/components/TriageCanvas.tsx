import { Maximize, Minus, Plus } from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { modelName } from "../lib/model";
import {
	buildGraph,
	type GraphNode,
	NODE_H,
	NODE_W,
	type Triage,
} from "./graph";

export const HEAT = ["#4fe3c9", "#6ea8ff", "#b08cff", "#ffb056", "#ff7a7a"];
const TIERS = ["light", "standard", "strong", "frontier"];

type View = { x: number; y: number; k: number };
const MIN_K = 0.1;
const MAX_K = 2;
// A chain that would have to shrink below READABLE_K to fit opens at START_K from its left end instead; the fit button still shows all of it.
const READABLE_K = 0.36;
const START_K = 0.6;
const PAD = 28;
const PAD_BOTTOM = 72; // room for the legend and the zoom controls
const clamp = (n: number, min: number, max: number) =>
	Math.min(max, Math.max(min, n));

export function TriageCanvas({
	t,
	inset,
	selected,
	onSelect,
}: {
	t: Triage;
	// Screen space covered by floating windows, kept free when the chain is fitted.
	inset: { top: number; right: number; bottom: number };
	selected: string;
	onSelect: (id: string) => void;
}) {
	const graph = useMemo(
		() => buildGraph(t.setup.steps, t.assessment.packages),
		[t],
	);
	const ref = useRef<HTMLElement>(null);
	const [view, setView] = useState<View>();
	const navigated = useRef(false);
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const dragged = useRef(false);

	const fit = useCallback(
		(whole = false) => {
			const el = ref.current;
			if (!el) return;
			const top = inset.top + PAD;
			const w = el.clientWidth - 2 * PAD - inset.right;
			const h = el.clientHeight - top - (inset.bottom || PAD_BOTTOM);
			const all = Math.min(w / graph.width, h / graph.height, 1);
			const k = whole || all >= READABLE_K ? Math.max(all, MIN_K) : START_K;
			setView({
				k,
				x: PAD + Math.max(0, (w - graph.width * k) / 2),
				y: top + Math.max(0, (h - graph.height * k) / 2),
			});
			navigated.current = false;
		},
		[graph, inset.top, inset.right, inset.bottom],
	);

	const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
		navigated.current = true;
		setView((v) => {
			if (!v) return v;
			const k = clamp(v.k * factor, MIN_K, MAX_K);
			const r = k / v.k;
			return { k, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r };
		});
	}, []);
	const zoomCentre = (factor: number) => {
		const el = ref.current;
		if (el) zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2);
	};

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		if (!navigated.current) fit();
		const observer = new ResizeObserver(() => {
			if (!navigated.current) fit();
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [fit]);

	// React's wheel listener is passive, and the browser's own page zoom has to be prevented.
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const onWheel = (e: WheelEvent) => {
			if (!e.ctrlKey && !e.metaKey) return;
			e.preventDefault();
			const r = el.getBoundingClientRect();
			zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [zoomAt]);

	const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
		const p = pointers.current.get(e.pointerId);
		if (!p) return;
		const others = [...pointers.current.values()].filter((q) => q !== p);
		const dx = e.clientX - p.x;
		const dy = e.clientY - p.y;
		if (!others.length) {
			if (!dragged.current) {
				// A press that barely moves is a click on a node, not a pan.
				if (Math.hypot(dx, dy) < 4) return;
				dragged.current = true;
				e.currentTarget.setPointerCapture(e.pointerId);
			}
			p.x = e.clientX;
			p.y = e.clientY;
			navigated.current = true;
			setView((v) => v && { ...v, x: v.x + dx, y: v.y + dy });
			return;
		}
		// Pinch: the point between the two fingers stays under them while the distance sets the zoom.
		const o = others[0];
		const r = e.currentTarget.getBoundingClientRect();
		const before = Math.hypot(p.x - o.x, p.y - o.y);
		const midBefore = {
			x: (p.x + o.x) / 2 - r.left,
			y: (p.y + o.y) / 2 - r.top,
		};
		p.x = e.clientX;
		p.y = e.clientY;
		const after = Math.hypot(p.x - o.x, p.y - o.y);
		const mid = { x: (p.x + o.x) / 2 - r.left, y: (p.y + o.y) / 2 - r.top };
		dragged.current = true;
		navigated.current = true;
		setView((v) => {
			if (!v || !before) return v;
			const k = clamp((v.k * after) / before, MIN_K, MAX_K);
			const s = k / v.k;
			return {
				k,
				x: mid.x - (midBefore.x - v.x) * s,
				y: mid.y - (midBefore.y - v.y) * s,
			};
		});
	};
	const onPointerEnd = (e: React.PointerEvent<HTMLElement>) => {
		pointers.current.delete(e.pointerId);
		// The click that ends a drag arrives after this event; it is swallowed in onClickCapture.
		if (!pointers.current.size) setTimeout(() => (dragged.current = false));
	};

	// A node reached by keyboard may sit outside the visible part of the canvas.
	const reveal = (n: GraphNode) => {
		const el = ref.current;
		if (!el) return;
		setView((v) => {
			if (!v) return v;
			const left = v.x + n.x * v.k;
			const top = v.y + n.y * v.k;
			const over = (start: number, size: number, room: number) =>
				start < PAD
					? PAD - start
					: Math.min(0, room - PAD - (start + size * v.k));
			const dx = over(left, NODE_W, el.clientWidth);
			const dy = over(top, NODE_H, el.clientHeight);
			return dx || dy ? { ...v, x: v.x + dx, y: v.y + dy } : v;
		});
	};

	const at = new Map(graph.nodes.map((n) => [n.id, n]));
	const heat = HEAT[t.hardness.score - 1];

	return (
		<section
			ref={ref}
			className="canvas"
			aria-label={`Agent chain for ${t.ticket.title}`}
			style={
				view &&
				({
					"--gx": `${view.x}px`,
					"--gy": `${view.y}px`,
					"--gs": `${28 * view.k}px`,
				} as React.CSSProperties)
			}
			onPointerDown={(e) => {
				if (!pointers.current.size) dragged.current = false;
				pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
			}}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerEnd}
			onPointerCancel={onPointerEnd}
			onClickCapture={(e) => {
				if (dragged.current) e.stopPropagation();
			}}
		>
			<div
				className="world"
				style={
					view
						? {
								transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
							}
						: { visibility: "hidden" }
				}
			>
				<svg
					className="edges"
					width={graph.width}
					height={graph.height}
					aria-hidden="true"
				>
					{graph.edges.map(({ from, to }) => {
						const a = at.get(from);
						const b = at.get(to);
						if (!a || !b) return null;
						const x1 = a.x + NODE_W;
						const y1 = a.y + NODE_H / 2;
						const y2 = b.y + NODE_H / 2;
						const bend = Math.max(40, (b.x - x1) / 2);
						const d = `M${x1},${y1} C${x1 + bend},${y1} ${b.x - bend},${y2} ${b.x},${y2}`;
						return (
							<g
								key={`${from}>${to}`}
								className="edge"
								data-active={
									from === selected || to === selected ? "" : undefined
								}
							>
								<path d={d} />
								<path d={d} className="edge-flow" />
								<circle cx={x1} cy={y1} r="3" />
								<circle cx={b.x} cy={y2} r="3" />
							</g>
						);
					})}
				</svg>
				{graph.columns.map((col) => (
					<span
						key={col.ids[0]}
						className="stage-label"
						style={{ left: col.x, top: col.y - 26 }}
					>
						{col.label}
					</span>
				))}
				{graph.nodes.map((n) => (
					<button
						key={n.id}
						type="button"
						className="node"
						data-tier={n.agent?.tier}
						aria-pressed={n.id === selected}
						style={{ left: n.x, top: n.y, width: NODE_W, height: NODE_H }}
						onClick={() => onSelect(n.id)}
						onFocus={(e) => {
							if (e.currentTarget.matches(":focus-visible")) reveal(n);
						}}
					>
						{n.agent ? (
							<>
								<span className="flex items-baseline justify-between gap-2">
									{/* The details show the full ID. */}
									<span className="model">{modelName(n.agent.model)}</span>
									{n.agent.title && (
										<span className="truncate text-xs text-[var(--muted)]">
											{n.agent.role}
										</span>
									)}
								</span>
								<span className="node-title">
									{n.agent.title ?? n.agent.role}
								</span>
							</>
						) : (
							<>
								<span className="flex items-baseline justify-between gap-2 text-xs">
									<span className="text-[var(--muted)]">
										{t.setup.pattern} setup
									</span>
									<span className="font-bold" style={{ color: heat }}>
										{t.hardness.score}/5 {t.hardness.label}
									</span>
								</span>
								<span className="node-title">{t.ticket.title}</span>
							</>
						)}
					</button>
				))}
			</div>

			<ul className="legend" aria-label="Node colour by model tier">
				{TIERS.map((tier) => (
					<li key={tier} data-tier={tier} className="model">
						{tier}
					</li>
				))}
			</ul>
			<div className="zoom">
				<button
					type="button"
					aria-label="Zoom out"
					onClick={() => zoomCentre(1 / 1.25)}
				>
					<Minus size={16} aria-hidden="true" />
				</button>
				<output aria-label="Zoom">{Math.round((view?.k ?? 1) * 100)}%</output>
				<button
					type="button"
					aria-label="Zoom in"
					onClick={() => zoomCentre(1.25)}
				>
					<Plus size={16} aria-hidden="true" />
				</button>
				<button
					type="button"
					aria-label="Fit the whole chain"
					onClick={() => fit(true)}
				>
					<Maximize size={16} aria-hidden="true" />
				</button>
			</div>
		</section>
	);
}
