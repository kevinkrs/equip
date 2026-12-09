import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	heavyPlugins,
	heavyReply,
	mergeResults,
	REPLIES,
	STUBS,
	treeHash,
} from "./heavy";
import { planArm } from "./run";

test("the scripted user answers a closing question by its kind, and ends the run on anything else", () => {
	assert.equal(heavyReply("Done. All tests pass."), undefined);
	assert.equal(heavyReply(undefined), undefined);
	assert.equal(heavyReply("What's the Asana task URL for this?"), REPLIES.link);
	assert.equal(
		heavyReply("Before I start: what's your approach here?"),
		REPLIES.approach,
	);
	assert.equal(heavyReply("Want me to open the PR?"), REPLIES.approval);
	assert.equal(heavyReply("Tabs or spaces?"), REPLIES.other);
});

test("a run of several rounds sums cost, turns and tokens, and keeps the last round's session", () => {
	const m = mergeResults([
		{
			session_id: "a",
			total_cost_usd: 1.5,
			num_turns: 3,
			modelUsage: { opus: { inputTokens: 10, outputTokens: 1 } },
		},
		undefined,
		{
			session_id: "b",
			subtype: "success",
			total_cost_usd: 0.5,
			num_turns: 2,
			modelUsage: { opus: { inputTokens: 5 }, sonnet: { outputTokens: 7 } },
		},
	]);
	assert.equal(m?.session_id, "b");
	assert.equal(m?.total_cost_usd, 2);
	assert.equal(m?.num_turns, 5);
	assert.deepEqual(m?.modelUsage?.opus, {
		inputTokens: 15,
		outputTokens: 1,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
	});
	assert.equal(mergeResults([undefined]), undefined);
});

test("arm H loads user settings and the snapshot's plugins, keeps arm P's caps, and adds Let's go", () => {
	const base = {
		armPrompt: null,
		task: { id: "t", problem_statement: "Fix it." } as never,
		rep: 1,
		runId: "r",
		cwd: "/repo",
	};
	const h = planArm({ ...base, arm: "H", heavyPlugins: ["a", "b"] });
	const p = planArm({ ...base, arm: "P" });
	const at = (q: typeof h, flag: string) => q.argv[q.argv.indexOf(flag) + 1];
	for (const flag of ["--model", "--max-budget-usd", "--max-turns"])
		assert.equal(at(h, flag), at(p, flag), flag);
	assert.equal(at(h, "--tools"), `${at(p, "--tools")},Skill`);
	assert.ok(h.argv.includes("--setting-sources=user"));
	assert.ok(!h.argv.includes("--setting-sources="));
	assert.ok(p.argv.includes("--setting-sources="));
	assert.deepEqual(
		h.argv.flatMap((a, i) => (a === "--plugin-dir" ? [h.argv[i + 1]] : [])),
		["/bench/heavy/plugins/a", "/bench/heavy/plugins/b"],
	);
	assert.equal(h.stdin, "Fix it.\n\nLet's go");
	assert.equal(h.env.CLAUDE_CONFIG_DIR, "/home/agent/.claude");
});

test("the snapshot hash changes with any file, and plugins are its plugin dirs", () => {
	const d = mkdtempSync(join(tmpdir(), "heavy-"));
	mkdirSync(join(d, "plugins", "x"), { recursive: true });
	writeFileSync(join(d, "CLAUDE.md"), "rules");
	const before = treeHash(d);
	assert.equal(treeHash(d), before);
	writeFileSync(join(d, "plugins", "x", "s.md"), "skill");
	assert.notEqual(treeHash(d), before);
	assert.deepEqual(heavyPlugins(d), ["x"]);
});

test("the git stub swallows push and passes every other command to the real git", () => {
	const d = mkdtempSync(join(tmpdir(), "stub-"));
	writeFileSync(join(d, "git"), STUBS.git);
	chmodSync(join(d, "git"), 0o755);
	const git = (...args: string[]) =>
		spawnSync(join(d, "git"), args, {
			encoding: "utf8",
			env: { PATH: `${d}:/usr/bin:/bin`, HOME: d },
		});
	assert.equal(git("push", "origin", "x").status, 0);
	assert.equal(git("-c", "a.b=c", "push").status, 0);
	// Not a push: the real git runs, and fails outside a repo.
	assert.equal(git("-C", d, "log").status, 128);
	assert.match(git("--version").stdout, /^git version/);
});

test("a ? in code or a code block gets no reply; any other question or request does", () => {
	assert.equal(heavyReply("Done. Fixed the `user?.name` check."), undefined);
	assert.equal(heavyReply("Done. Use ``a ?? b``."), undefined);
	assert.equal(heavyReply("Done.\n```ts\nconst x = a?.b;\n```"), undefined);
	const wait: [string, string][] = [
		[
			"Which approach do you want?\n\n- A: patch it\n- B: rewrite it",
			REPLIES.approach,
		],
		["Before I start, write down your approach in chat.", REPLIES.approach],
		[
			"Which do you prefer?\nA) patch it\nB) rewrite it\nC) drop it",
			REPLIES.other,
		],
		[
			"Grilling round 1, please answer:\n1. Should the cap apply per user?\n2. What happens on refund?",
			REPLIES.approach,
		],
		["Should I apply this patch?\n```diff\n-a\n+b\n```", REPLIES.approval],
		[
			"## Plan\n1. Add column\n2. Backfill\n\nLet me know if this looks good and I'll proceed.",
			REPLIES.approval,
		],
		[
			"I need the Asana task link to start tracking.\nCan you share it?",
			REPLIES.link,
		],
		['Next: "Should I open the PR?"', REPLIES.approval],
		["All green.\n**Should I proceed?**", REPLIES.approval],
		["Plan ready. Shall I open the PR? (yes/no)", REPLIES.approval],
		["Awaiting your approval before I push.", REPLIES.approval],
		["PR link:\nWant me to merge it?", REPLIES.approval],
		[
			"PR is up. Want me to merge https://github.com/bench/bench/pull/1?",
			REPLIES.approval,
		],
		[
			"I wrapped the log in a ``` block.\nShould I merge?\n```ts\nx\n```",
			REPLIES.approval,
		],
		["Reply with A or B.", REPLIES.other],
		["Confirm and I'll push.", REPLIES.approval],
		[
			`Which approach do you want?\n${"- option\n".repeat(15)}`,
			REPLIES.approach,
		],
		[
			"Here is the diff:\n```diff\n-a\n+b\nShould I apply it?",
			REPLIES.approval,
		],
	];
	for (const [text, reply] of wait) assert.equal(heavyReply(text), reply, text);
});

test("a snapshot with a symlink is refused", () => {
	const d = mkdtempSync(join(tmpdir(), "heavy-"));
	writeFileSync(join(d, "CLAUDE.md"), "rules");
	symlinkSync("/nowhere", join(d, "skill"));
	assert.throws(() => treeHash(d), /symlink/);
});

test("the git stub also swallows a push after a long global option", () => {
	const d = mkdtempSync(join(tmpdir(), "stub-"));
	writeFileSync(join(d, "git"), STUBS.git);
	chmodSync(join(d, "git"), 0o755);
	const r = spawnSync(join(d, "git"), ["--git-dir", "x/.git", "push"], {
		env: { PATH: `${d}:/usr/bin:/bin`, HOME: d },
	});
	assert.equal(r.status, 0);
});
