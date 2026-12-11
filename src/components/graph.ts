import { modelName } from "../lib/model";
import type { Assessment, Setup } from "../lib/setup";

export type Triage = Setup;
export type Step = Triage["setup"]["steps"][number];
export type Agent = Step["agents"][number];

// The UI's name for a model: claude-sonnet-5-5 reads "Sonnet 5.5". Anything else stays its raw ID; the setup keeps the full one.
export function modelLabel(id: string) {
	const name = modelName(id);
	const m = /^claude-([a-z]+)-(\d+)-(\d{1,2})(?:-\d{8})?$/.exec(name);
	return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : name;
}

// A link's hash: `#<file>` opens that ticket on the canvas, `#<file>/<agent>` its reasoning at that agent.
export function viewOfHash(hash: string) {
	const [run, raw] = hash.replace(/^#/, "").split("/");
	let key: string | undefined;
	// A hand-edited or cut link must not take the page down.
	try {
		key = raw ? decodeURIComponent(raw) : undefined;
	} catch {}
	return { run: run || undefined, key };
}

export const decisionsFor = (t: Pick<Triage, "decisions">, agent: Agent) =>
	t.decisions.filter((d) => d.rule === agent.rule);

export const NODE_W = 204;
export const NODE_H = 80;
const COL_GAP = 64;
const ROW_GAP = 22;
const LABEL_H = 30;
export const TICKET = "ticket";

export type GraphNode = {
	id: string;
	x: number;
	y: number;
	agent?: Agent;
	step?: Step;
};

// Columns run left to right: the ticket, then one column per step, except that a design review right after
// a review shares its column (both read the work, neither reads the other). Every column is centred vertically.
export function buildGraph(steps: Step[], packages: Assessment["packages"]) {
	const dependsOn = new Map(packages.map((p) => [p.id, p.dependsOn]));
	const groups: {
		stage: Step["stage"];
		label: string;
		members: { agent: Agent; step: Step }[];
	}[] = [];
	for (const step of steps) {
		const members = step.agents.map((agent) => ({ agent, step }));
		const last = groups.at(-1);
		if (step.stage === "design-review" && last?.stage === "review")
			last.members.push(...members);
		else groups.push({ stage: step.stage, label: step.label, members });
	}
	const tallest = Math.max(1, ...groups.map((g) => g.members.length));
	const colHeight = (n: number) => n * NODE_H + (n - 1) * ROW_GAP;
	const height = LABEL_H + colHeight(tallest);

	const columns = [
		{ label: "Ticket", ids: [TICKET] },
		...groups.map((g, c) => ({
			label: g.label,
			ids: g.members.map((_, i) => `${c}-${i}`),
		})),
	].map((col, c) => ({
		...col,
		x: c * (NODE_W + COL_GAP),
		y: LABEL_H + (colHeight(tallest) - colHeight(col.ids.length)) / 2,
	}));

	const nodes: GraphNode[] = columns.flatMap((col, c) =>
		col.ids.map((id, i) => ({
			id,
			x: col.x,
			y: col.y + i * (NODE_H + ROW_GAP),
			agent: c ? groups[c - 1].members[i].agent : undefined,
			step: c ? groups[c - 1].members[i].step : undefined,
		})),
	);

	const edges: { from: string; to: string }[] = [];
	const owner = new Map<string, string>(); // package id -> the work node that does it
	const work: string[] = [];
	const feeds = new Set<string>(); // work nodes another work node depends on
	let prev = [TICKET];
	let entry = [TICKET]; // the last column that is not work
	groups.forEach((group, c) => {
		const ids = columns[c + 1].ids;
		const agents = group.members.map((m) => m.agent);
		if (group.stage === "work") {
			agents.forEach((agent, i) => {
				const deps = [
					...new Set(
						agent.packages
							.flatMap((id) => dependsOn.get(id) ?? [])
							.map((d) => owner.get(d))
							.filter((id): id is string => !!id),
					),
				];
				for (const from of deps) feeds.add(from);
				for (const from of deps.length ? deps : entry)
					edges.push({ from, to: ids[i] });
			});
			// Registered after the column, so packages done by one worker never link it to itself.
			agents.forEach((agent, i) => {
				for (const id of agent.packages) owner.set(id, ids[i]);
			});
			work.push(...ids);
		} else {
			const from =
				groups[c - 1]?.stage === "work"
					? work.filter((id) => !feeds.has(id))
					: prev;
			for (const f of from) for (const to of ids) edges.push({ from: f, to });
			entry = ids;
		}
		prev = ids;
	});

	return {
		columns,
		nodes,
		edges,
		width: columns.length * (NODE_W + COL_GAP) - COL_GAP,
		height,
	};
}
