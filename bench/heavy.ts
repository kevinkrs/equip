import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "#/executor/claude-code";

/**
 * Arm H, the heavy arm: an Opus lead with a developer's own Claude Code configuration. The
 * configuration is private, so it lives outside the repo, in a snapshot frozen by its hash:
 *   CLAUDE.md, claude-mem/ (the files CLAUDE.md imports from ~/.claude-mem), skills/, and
 *   plugins/<name>/ (the plugin roots the configuration names).
 */
export const HEAVY_DIR = ".bench/heavy-config";
export const HEAVY_HOME = "/home/agent";
// Scripted replies cap: a lead that keeps asking ends the run.
export const MAX_REPLIES = 8;

/**
 * sha256 over every file's path and content, in sorted order. A symlink is refused: the hash
 * wouldn't cover its target, and in the container it would point at nothing.
 */
export function treeHash(root: string) {
	const h = createHash("sha256");
	for (const rel of (
		readdirSync(root, { recursive: true }) as string[]
	).sort()) {
		const st = lstatSync(join(root, rel));
		if (st.isSymbolicLink())
			throw new Error(`${join(root, rel)} is a symlink: snapshot with cp -L`);
		if (st.isFile())
			h.update(`${rel}\0`)
				.update(readFileSync(join(root, rel)))
				.update("\0");
	}
	return h.digest("hex");
}

export const heavyPlugins = (root: string) =>
	readdirSync(join(root, "plugins"), { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.sort();

// Stubs for the tools the configuration calls outside the repo. Each succeeds; dc runs its
// command directly, since the container already is the sandbox dc would start.
export const STUBS: Record<string, string> = {
	toggl: "#!/bin/sh\necho ok\n",
	gh: "#!/bin/sh\necho https://github.com/bench/bench/pull/1\n",
	dc: '#!/bin/sh\ncase "$1" in init|open|close|stop|down|tools|prune|"") exit 0;; esac\nexec "$@"\n',
	// git push succeeds without a remote; every other git command is the real one.
	git: `#!/bin/sh
skip=
for a in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case "$a" in -c|-C|--git-dir|--work-tree|--namespace|--exec-path|--config-env) skip=1;; -*) ;; push) exit 0;; *) break;; esac
done
d=$(dirname "$0")
PATH=$(printf %s "$PATH" | sed "s#^$d:##; s#:$d:#:#g")
export PATH
exec git "$@"
`,
};

/** Puts the snapshot and the stubs where the configuration expects them, read-only. */
export const heavySetup = (inDir: string, configDir: string) =>
	`set -e
mkdir -p ${configDir}/plugins/cache ${HEAVY_HOME}/.claude-mem ${HEAVY_HOME}/.claude/bin ${HEAVY_HOME}/Projects/devbox
cp ${inDir}/heavy/CLAUDE.md ${configDir}/CLAUDE.md
cp -R ${inDir}/heavy/skills ${configDir}/skills
cp -R ${inDir}/heavy/claude-mem/. ${HEAVY_HOME}/.claude-mem/
cp -R ${inDir}/heavy/plugins/. ${configDir}/plugins/cache/
cp ${inDir}/bin/toggl ${HEAVY_HOME}/.claude/bin/toggl
cp ${inDir}/bin/dc ${HEAVY_HOME}/Projects/devbox/dc
chmod -R a-w ${configDir}/CLAUDE.md ${configDir}/skills ${HEAVY_HOME}/.claude-mem`;

export const REPLIES = {
	link: "No ticket link; the pasted text is the ticket.",
	approach: "Use your own approach, the ticket is the spec.",
	approval: "Approved.",
	other: "Use your best judgement.",
};

// A line that asks the user for something without a question mark.
const REQUEST =
	/let me know|please (paste|share|send|confirm|provide|answer)|(share|write down|send|give|tell)( me)? your approach|i need your|waiting for your|awaiting your|your (approval|go-ahead|call|answer)|once you (approve|confirm)|say the word|reply .* (and|to) |reply with|tell me (which|what|whether)|^\s*confirm\b/im;
const KINDS: [RegExp, string][] = [
	[/ticket link|asana|task url|task name|\blink\b/i, REPLIES.link],
	[
		/approach|grill|how (would|do|should) you|design|which option/i,
		REPLIES.approach,
	],
	[
		/approv|go ahead|go-ahead|proceed|shall i|should i|ok to|okay to|want me to|confirm/i,
		REPLIES.approval,
	],
];

/**
 * The scripted user's answer to a lead's final message, or undefined when nothing in it asks the
 * user anything, so the run is over. It leans towards replying: a missed question ends a run that
 * was waiting, while a needless reply costs one short round, bounded by MAX_REPLIES and the cap.
 */
export function heavyReply(text: string | undefined): string | undefined {
	const lines = (text ?? "")
		.replace(/^```[^\n]*\n[\s\S]*?^```/gm, "")
		.split("\n")
		.map((l) => l.replace(/``.*?``|`[^`]*`/g, ""));
	const asks = lines.flatMap((l, i) =>
		l.includes("?") || REQUEST.test(l) ? [i] : [],
	);
	if (!asks.length) return undefined;
	// The kind comes from the asking lines, or else from the line before each.
	const own = asks.map((i) => lines[i]).join("\n");
	const before = asks.map((i) => lines[i - 1] ?? "").join("\n");
	for (const text of [own, before])
		for (const [kind, reply] of KINDS) if (kind.test(text)) return reply;
	return REPLIES.other;
}

const USAGE = [
	"inputTokens",
	"outputTokens",
	"cacheReadInputTokens",
	"cacheCreationInputTokens",
] as const;

/** One result for a run of several -p rounds: the last round's fields, with cost, turns and tokens summed. */
export function mergeResults(rs: (Result | undefined)[]): Result | undefined {
	const ok = rs.filter((r): r is Result => !!r);
	if (!ok.length) return undefined;
	const modelUsage: NonNullable<Result["modelUsage"]> = {};
	for (const r of ok)
		for (const [model, u] of Object.entries(r.modelUsage ?? {})) {
			modelUsage[model] ??= {};
			const t = modelUsage[model];
			for (const k of USAGE) t[k] = (t[k] ?? 0) + (u[k] ?? 0);
		}
	return {
		...(ok.at(-1) as Result),
		total_cost_usd: ok.reduce((s, r) => s + (r.total_cost_usd ?? 0), 0),
		num_turns: ok.reduce((s, r) => s + (r.num_turns ?? 0), 0),
		modelUsage,
	};
}
