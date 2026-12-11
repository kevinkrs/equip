import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { models, parallelOf, pkg, setupOf } from "./fixtures";
import { runStages } from "./run";

// A fake `claude -p`: it logs what it saw per agent, runs <agent>.sh from its log dir when present
// (to fail, print bad JSON or tamper), else edits the repo and prints a canned -p JSON.
const FAKE = `#!/usr/bin/env bash
set -eu
log=__LOG__
agent=$(tr , '\\n' <<<"$OTEL_RESOURCE_ATTRIBUTES" | sed -n 's/^equip\\.agent_id=//p')
cat >"$log/$agent.stdin"
env >"$log/$agent.env"
printf '%s\n' "$@" >"$log/$agent.argv"
echo "$agent" >>"$log/order"
[[ -f $log/$agent.sh ]] && . "$log/$agent.sh"
echo "new from $agent" >"$agent.txt"
echo "edit by $agent" >>README.md
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"done by %s","total_cost_usd":0.5}\\n' "$agent"
`;

const fixture = (
	setup = setupOf([pkg("pay", 2)], { risk: 4 }),
	drop: string[] = [],
) => {
	const repo = mkdtempSync(join(tmpdir(), "equip-run-repo-"));
	const log = mkdtempSync(join(tmpdir(), "equip-run-log-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	git("init", "-q");
	writeFileSync(join(repo, "README.md"), "hello\n");
	git("add", "README.md");
	git(
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"init",
	);
	setup.setup.steps = setup.setup.steps.filter((s) => !drop.includes(s.stage));
	const setupFile = join(log, "setup.json");
	writeFileSync(setupFile, JSON.stringify(setup));
	const claudeBin = join(log, "fake-claude.sh");
	writeFileSync(claudeBin, FAKE.replace("__LOG__", log));
	chmodSync(claudeBin, 0o755);
	const recordRoot = mkdtempSync(join(tmpdir(), "equip-run-record-"));
	const run = (extra: Partial<Parameters<typeof runStages>[0]> = {}) =>
		runStages({
			setupFile,
			repo,
			claudeBin,
			auth: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token" },
			runId: "r1",
			recordRoot,
			...extra,
		});
	const as = (agent: string, script: string) =>
		writeFileSync(join(log, `${agent}.sh`), script);
	const read = (...p: string[]) => readFileSync(join(...p), "utf8");
	const runDir = join(recordRoot, "r1");
	const order = () => read(log, "order").trim().split("\n");
	return { repo, log, setupFile, run, as, read, runDir, order, git };
};

// Three workers in two waves without an orchestrator: work-3 depends on work-1.
const threeWorkers = () =>
	fixture(
		parallelOf([[pkg("a", 2), pkg("b", 2)], [pkg("c", 2, ["a"])]], { risk: 4 }),
		["orchestrate"],
	);

test("a run executes its stages in order and records each process", async () => {
	const f = fixture();
	const start = f.git("rev-parse", "HEAD").trim();
	const summary = await f.run();
	assert.deepStrictEqual(f.order(), ["work-1", "review-1"]);
	assert.ok(
		!existsSync(join(f.repo, ".equip")),
		"the record stays out of the repo",
	);
	// Agents can read the summaries, and nothing else of the record.
	for (const agent of f.order()) {
		const argv = f.read(f.log, `${agent}.argv`).trim().split("\n");
		assert.deepStrictEqual(
			argv.filter((a, i) => a === "--add-dir" || argv[i - 1] === "--add-dir"),
			["--add-dir", join(f.runDir, "summaries")],
		);
	}
	const record = JSON.parse(f.read(f.runDir, "run.json"));
	assert.deepStrictEqual(record, summary);
	assert.equal(record.status, "ok");
	assert.equal(record.start, start);
	assert.deepStrictEqual(
		record.rows,
		["work-1", "review-1"].map((agent) => ({
			stage: agent.replace(/-1$/, ""),
			agent,
			status: "ok",
			exit: 0,
			cost_usd: 0.5,
			num_turns: 2,
			error: null,
		})),
	);
	const setup = f.read(f.runDir, "setup.json");
	assert.equal(setup, f.read(f.setupFile));
	assert.equal(
		f.read(f.runDir, "setup.sha256").trim(),
		createHash("sha256").update(setup).digest("hex"),
	);
	assert.equal(
		JSON.parse(f.read(f.runDir, "stages", "review-1.json")).result,
		"done by review-1",
	);
	// A quiet process leaves no stderr file.
	assert.ok(!existsSync(join(f.runDir, "stages", "review-1.err")));
	assert.match(f.read(f.log, "work-1.stdin"), /^# Ticket: Fix pay/);
});

test("summaries hold each result and the diff since the start, new files included", async () => {
	const f = fixture();
	await f.run();
	assert.equal(f.read(f.runDir, "summaries", "work-1.md"), "done by work-1\n");
	const diff = f.read(f.runDir, "summaries", "diff.patch");
	assert.match(diff, /\+edit by work-1\n\+edit by review-1/);
	assert.match(diff, /new file mode[\s\S]*\+new from work-1/);
	assert.ok(!diff.includes(".equip"), "the run record stays out of the diff");
	// The runner's own index never touches the repo's index.
	assert.equal(f.git("diff", "--cached", "--name-only"), "");
});

test("a process sees only the plan env, PATH, HOME and the auth token", async () => {
	process.env.EQUIP_RUN_SENTINEL = "leaked";
	try {
		const f = fixture();
		await f.run();
		const env = f.read(f.log, "work-1.env");
		assert.ok(!env.includes("EQUIP_RUN_SENTINEL"));
		assert.match(env, /^CLAUDE_CODE_OAUTH_TOKEN=fake-token$/m);
		assert.match(env, /^PATH=/m);
		assert.match(env, /^HOME=/m);
		assert.match(env, /^CLAUDE_CONFIG_DIR=/m);
		const names = env.match(/^[A-Z_][A-Z0-9_]*(?==)/gm) ?? [];
		// Bash adds PWD, SHLVL and _ itself.
		const allowed = [
			"CLAUDE_CODE_OAUTH_TOKEN",
			"PATH",
			"HOME",
			"CLAUDE_CONFIG_DIR",
			"CLAUDE_CODE_DISABLE_AUTO_MEMORY",
			"OTEL_RESOURCE_ATTRIBUTES",
			"PWD",
			"OLDPWD",
			"SHLVL",
			"_",
		];
		assert.deepStrictEqual(
			names.filter((n) => !allowed.includes(n)),
			[],
		);
	} finally {
		delete process.env.EQUIP_RUN_SENTINEL;
	}
});

test("a setup changed during the run stops it before the next stage", async () => {
	const f = fixture();
	f.as("work-1", `echo " " >>${f.runDir}/setup.json\n`);
	await assert.rejects(() => f.run(), /setup\.json changed/);
	assert.deepStrictEqual(f.order(), ["work-1"]);
	assert.equal(JSON.parse(f.read(f.runDir, "run.json")).status, "failed");
});

test("a failed worker skips its dependants, not independent workers, and ends the run", async () => {
	const f = threeWorkers();
	f.as("work-1", "exit 1\n");
	const summary = await f.run();
	assert.deepStrictEqual(f.order(), ["work-1", "work-2"]);
	assert.equal(summary.status, "failed");
	assert.deepStrictEqual(
		summary.rows.map((r) => [r.agent, r.status, r.exit]),
		[
			["work-1", "failed", 1],
			["work-2", "ok", 0],
			["work-3", "skipped", null],
		],
	);
});

test("is_error and unparsable output count as failures", async () => {
	const f = threeWorkers();
	f.as(
		"work-1",
		'printf \'{"type":"result","is_error":true,"result":"gave up","num_turns":1,"total_cost_usd":0.1}\\n\'; exit 0\n',
	);
	f.as("work-2", "echo not json; exit 0\n");
	const summary = await f.run();
	assert.equal(summary.status, "failed");
	assert.deepStrictEqual(
		summary.rows.map((r) => [r.agent, r.status, r.exit, r.cost_usd]),
		[
			["work-1", "failed", 0, 0.1],
			["work-2", "failed", 0, null],
			["work-3", "skipped", null, null],
		],
	);
	assert.equal(f.read(f.runDir, "summaries", "work-1.md"), "gave up\n");
	assert.match(summary.rows[0].error ?? "", /gave up/);
	// Only the result event is kept, never other output.
	assert.equal(f.read(f.runDir, "stages", "work-2.json"), "");
	assert.ok(!existsSync(join(f.runDir, "summaries", "work-2.md")));
});

test("auth must be exactly one token variable, checked before anything is written", async () => {
	const f = fixture();
	for (const auth of <Record<string, string>[]>[
		{},
		{ OTHER: "x" },
		{ CLAUDE_CODE_OAUTH_TOKEN: "a", ANTHROPIC_API_KEY: "b" },
		{ ANTHROPIC_API_KEY: "" },
	])
		await assert.rejects(() => f.run({ auth }), /auth must be exactly one of/);
	assert.ok(!existsSync(f.runDir));
	assert.equal(
		(await f.run({ auth: { ANTHROPIC_API_KEY: "k" } })).status,
		"ok",
	);
});

test("a setup the adapter cannot plan creates no run dir", async () => {
	const f = fixture();
	writeFileSync(
		f.setupFile,
		JSON.stringify(
			setupOf([pkg("pay", 2)], {
				tiers: { ...models, light: "openai:gpt-5-mini" },
			}),
		),
	);
	await assert.rejects(() => f.run(), /Anthropic models only/);
	assert.ok(!existsSync(f.runDir));
});

test("an error during the run leaves run.json failed with the error", async () => {
	const f = fixture();
	f.as("work-1", "rm -rf .git\n");
	await assert.rejects(() => f.run(), /git/);
	const record = JSON.parse(f.read(f.runDir, "run.json"));
	assert.equal(record.status, "failed");
	assert.match(record.error, /git/);
});

test("the config root is removed after an ok run and after a failed one", async () => {
	const configRoot = (f: ReturnType<typeof fixture>) =>
		dirname(
			f.read(f.log, "work-1.env").match(/^CLAUDE_CONFIG_DIR=(.*)$/m)?.[1] ?? "",
		);
	const ok = fixture();
	await ok.run();
	assert.ok(!existsSync(configRoot(ok)));
	const failed = fixture();
	failed.as("work-1", "rm -rf .git\n");
	await assert.rejects(() => failed.run());
	assert.ok(!existsSync(configRoot(failed)));
});

test("the runner's git ignores helpers an agent sets in .git/config and gets no inherited env", async () => {
	process.env.EQUIP_RUN_SENTINEL = "leaked";
	try {
		const f = fixture();
		// One helper per hook, each leaving its own marker, so each flag is proven on its own.
		const helper = (name: string) => {
			const file = join(f.log, `${name}.sh`);
			writeFileSync(file, `#!/bin/sh\nenv >>${f.log}/${name}.env\n`);
			chmodSync(file, 0o755);
			return file;
		};
		f.as(
			"work-1",
			`git config core.fsmonitor ${helper("fsmonitor")}\ngit config diff.external ${helper("external")}\n`,
		);
		await f.run();
		for (const name of ["fsmonitor", "external"])
			assert.ok(!existsSync(join(f.log, `${name}.env`)), name);
		assert.match(
			f.read(f.runDir, "summaries", "diff.patch"),
			/\+new from work-1/,
		);
	} finally {
		delete process.env.EQUIP_RUN_SENTINEL;
	}
});

test("work in the tree before the run stays out of diff.patch", async () => {
	const f = fixture();
	writeFileSync(join(f.repo, "secret.txt"), "TOKEN=abc\n");
	writeFileSync(join(f.repo, "README.md"), "hello\nmine\n");
	const summary = await f.run();
	const diff = f.read(f.runDir, "summaries", "diff.patch");
	assert.ok(!diff.includes("secret") && !diff.includes("+mine"), diff);
	assert.match(diff, /\+edit by work-1/);
	assert.match(summary.base_tree, /^[0-9a-f]{40}$/);
	assert.equal(summary.start, f.git("rev-parse", "HEAD").trim());
});

test("edits to committed .equip files show in the diff", async () => {
	const f = fixture();
	mkdirSync(join(f.repo, ".equip"));
	writeFileSync(join(f.repo, ".equip", "profile.json"), "{}\n");
	f.git("add", ".equip/profile.json");
	f.git(
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"profile",
	);
	f.as("work-1", "echo '{\"x\":1}' >.equip/profile.json\n");
	await f.run();
	const diff = f.read(f.runDir, "summaries", "diff.patch");
	assert.match(diff, /\.equip\/profile\.json[\s\S]*\+\{"x":1\}/);
});

test("a setup changed during the last stage fails the run", async () => {
	const f = fixture();
	f.as("review-1", `echo " " >>${f.runDir}/setup.json\n`);
	await assert.rejects(() => f.run(), /setup\.json changed/);
	assert.equal(JSON.parse(f.read(f.runDir, "run.json")).status, "failed");
});

test("only a success result counts as ok: max turns or an empty object fail", async () => {
	const f = threeWorkers();
	f.as(
		"work-1",
		'printf \'{"type":"result","subtype":"error_max_turns","is_error":false,"num_turns":40}\\n\'; exit 0\n',
	);
	f.as("work-2", "echo '{}'; exit 0\n");
	const summary = await f.run();
	assert.deepStrictEqual(
		summary.rows.map((r) => [r.agent, r.status, r.num_turns]),
		[
			["work-1", "failed", 40],
			["work-2", "failed", null],
			["work-3", "skipped", null],
		],
	);
	assert.match(summary.rows[0].error ?? "", /error_max_turns/);
});

test("a failed process records why, and its stderr goes to stages/<agent>.err only", async () => {
	const missing = fixture();
	const summary = await missing.run({
		claudeBin: join(missing.log, "no-claude"),
	});
	assert.equal(summary.rows[0].status, "failed");
	assert.match(summary.rows[0].error ?? "", /ENOENT/);

	const f = fixture();
	f.as("work-1", "echo boom >&2; exit 2\n");
	const [row] = (await f.run()).rows;
	assert.deepStrictEqual([row.status, row.exit], ["failed", 2]);
	assert.equal(row.error, "exit 2");
	assert.equal(f.read(f.runDir, "stages", "work-1.err"), "boom\n");
});

test("a process past the timeout is killed and counts as failed", async () => {
	const f = fixture();
	f.as("work-1", "exec sleep 3\n");
	const [row] = (await f.run({ timeoutMs: 200 })).rows;
	assert.equal(row.status, "failed");
	assert.match(row.error ?? "", /SIGKILL/);
});

test("a symlink, hard link or FIFO an agent plants in summaries/ is never written through", async () => {
	const outside = mkdtempSync(join(tmpdir(), "equip-run-outside-"));
	const target = join(outside, "zshrc");
	writeFileSync(target, "original\n");
	for (const plant of [
		`ln -s ${target} "$s/work-1.md"`,
		`ln ${target} "$s/work-1.md"`,
		`mkfifo "$s/work-1.md" "$s/diff.patch"`,
	]) {
		const f = fixture();
		f.as("work-1", `s=${f.runDir}/summaries\n${plant}\n`);
		assert.equal((await f.run()).status, "ok", plant);
		assert.equal(readFileSync(target, "utf8"), "original\n", plant);
		assert.equal(
			f.read(f.runDir, "summaries", "work-1.md"),
			"done by work-1\n",
		);
		assert.match(
			f.read(f.runDir, "summaries", "diff.patch"),
			/\+edit by work-1/,
		);
	}

	const dir = fixture();
	dir.as(
		"work-1",
		`rm -rf ${dir.runDir}/summaries\nln -s ${outside} ${dir.runDir}/summaries\n`,
	);
	await assert.rejects(() => dir.run(), /summaries/);
	assert.ok(!existsSync(join(outside, "work-1.md")));
	assert.equal(JSON.parse(dir.read(dir.runDir, "run.json")).status, "failed");
});

test("a FIFO in place of setup.json fails the run instead of hanging it", async () => {
	const f = fixture();
	f.as("work-1", `rm ${f.runDir}/setup.json\nmkfifo ${f.runDir}/setup.json\n`);
	await assert.rejects(() => f.run(), /setup\.json/);
});

test("diff.patch shows binary files as text", async () => {
	const f = fixture();
	f.as("work-1", "printf 'a\\0b\\n' >bin.dat\n");
	await f.run();
	const diff = f.read(f.runDir, "summaries", "diff.patch");
	assert.ok(!diff.includes("Binary files"), diff);
	assert.match(diff, /bin\.dat/);
});

test("an existing run dir is refused and left as it was", async () => {
	const f = fixture();
	await f.run();
	const before = f.read(f.runDir, "run.json");
	await assert.rejects(() => f.run(), /EEXIST/);
	assert.equal(f.read(f.runDir, "run.json"), before);
});

test("a run id that could leave the record root is rejected before anything is written", async () => {
	const f = fixture();
	for (const runId of ["../x", "a/b", "", "."])
		await assert.rejects(() => f.run({ runId }), /run id/);
	assert.ok(!existsSync(f.runDir));
});

test("a skipped worker skips its own dependants too", async () => {
	// Waves: work-1 (a) and work-2 (d), then work-3 (b after a), then work-4 (c after b).
	const f = fixture(
		parallelOf([
			[pkg("a", 2), pkg("d", 2)],
			[pkg("b", 2, ["a"])],
			[pkg("c", 2, ["b"])],
		]),
		["orchestrate"],
	);
	f.as("work-1", "exit 1\n");
	const summary = await f.run();
	assert.deepStrictEqual(f.order(), ["work-1", "work-2"]);
	assert.deepStrictEqual(
		summary.rows.map((r) => [r.agent, r.status]),
		[
			["work-1", "failed"],
			["work-2", "ok"],
			["work-3", "skipped"],
			["work-4", "skipped"],
		],
	);
});

test("with an orchestrator the work stage is one process with its agents file written", async () => {
	const f = fixture(parallelOf([[pkg("a", 2), pkg("b", 2)]], { risk: 4 }));
	assert.equal((await f.run()).status, "ok");
	assert.deepStrictEqual(f.order(), ["orchestrate-1", "review-1"]);
	const argv = f.read(f.log, "orchestrate-1.argv").trim().split("\n");
	assert.equal(argv[argv.indexOf("--agent") + 1], "orchestrate-1");
	const agents = JSON.parse(f.read(argv[argv.indexOf("--agents") + 1]));
	assert.deepStrictEqual(Object.keys(agents), [
		"orchestrate-1",
		"work-1",
		"work-2",
	]);
});

test("a record root inside the repo or relative is refused before anything is written", async () => {
	const f = fixture();
	await assert.rejects(
		() => f.run({ recordRoot: join(f.repo, "records") }),
		/recordRoot .* must be outside the repo/,
	);
	await assert.rejects(
		() => f.run({ recordRoot: "records" }),
		/recordRoot records must be an absolute path/,
	);
	assert.ok(!existsSync(join(f.repo, "records")));
	assert.ok(!existsSync(f.runDir));
});

test("a record root inside the repo is refused when the repo path goes through a symlink", async () => {
	const f = fixture();
	const link = join(mkdtempSync(join(tmpdir(), "equip-run-link-")), "repo");
	symlinkSync(f.repo, link);
	await assert.rejects(
		() => f.run({ repo: link, recordRoot: join(f.repo, "records") }),
		/recordRoot .* must be outside the repo/,
	);
	assert.ok(!existsSync(join(f.repo, "records")));
});

test("a run.json that can't be written doesn't hide the error that ended the run", async () => {
	const f = fixture();
	f.as(
		"work-1",
		`rm -rf .git\nrm -f ${f.runDir}/run.json\nmkdir ${f.runDir}/run.json\n`,
	);
	await assert.rejects(() => f.run(), /git/);
});

test("tierOnly runs the single tier-only worker", async () => {
	const f = fixture(setupOf([pkg("a", 2), pkg("b", 2)]));
	const summary = await f.run({ tierOnly: true });
	assert.deepStrictEqual(f.order(), ["tier-only"]);
	assert.deepStrictEqual(
		summary.rows.map((r) => [r.stage, r.agent, r.status]),
		[["work", "tier-only", "ok"]],
	);
});

test("a setup with a design stop warns that equip run doesn't stop for the OK", async () => {
	const f = fixture(
		setupOf([pkg("pay", 4)], { risk: 4, sensitive: ["money"] }),
	);
	const lines: string[] = [];
	await f.run({ progress: (l) => lines.push(l) });
	assert.equal(
		lines[0],
		"This setup has a design stop; /equip runs it with your OK.",
	);
	assert.deepStrictEqual(f.order(), ["design-1", "work-1", "review-1"]);
	const plain: string[] = [];
	await fixture().run({ progress: (l) => plain.push(l) });
	assert.ok(!plain.some((l) => l.includes("design stop")));
});

test("extraEnv passes only the telemetry and proxy allowlist through", async () => {
	const f = fixture();
	await f.run({
		extraEnv: {
			CLAUDE_CODE_ENABLE_TELEMETRY: "1",
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
			HTTPS_PROXY: "http://proxy:3128",
		},
	});
	const env = f.read(f.log, "work-1.env");
	assert.match(env, /^CLAUDE_CODE_ENABLE_TELEMETRY=1$/m);
	assert.match(env, /^OTEL_EXPORTER_OTLP_ENDPOINT=http:\/\/collector:4318$/m);
	assert.match(env, /^HTTPS_PROXY=http:\/\/proxy:3128$/m);
	// The plan's own attributes are never replaced.
	assert.match(env, /^OTEL_RESOURCE_ATTRIBUTES=equip\.run_id=r1,/m);
	for (const name of [
		"OTEL_RESOURCE_ATTRIBUTES",
		"CLAUDE_CONFIG_DIR",
		"ANTHROPIC_BASE_URL",
		"NODE_OPTIONS",
		"PATH",
	]) {
		const g = fixture();
		await assert.rejects(
			() => g.run({ extraEnv: { [name]: "x" } }),
			new RegExp(`extraEnv may not set ${name}`),
		);
		assert.ok(!existsSync(g.runDir));
	}
});

test("each tool call prints one short line, the stage prints start and end, and the record keeps only the result event", async () => {
	const f = fixture();
	// stream-json as claude -p prints it: init, assistant turns with tool_use blocks, tool results, then the result.
	const events = [
		{ type: "system", subtype: "init", model: "claude-sonnet-5-5" },
		{
			type: "assistant",
			message: {
				content: [
					{ type: "text", text: "Fixing it." },
					{
						type: "tool_use",
						name: "Edit",
						input: {
							file_path: "__CWD__/src/x.ts",
							old_string: "SECRET-OLD",
							new_string: "SECRET-NEW",
						},
					},
				],
			},
		},
		{
			type: "user",
			message: { content: [{ type: "tool_result", content: "SECRET-OUT" }] },
		},
		{
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						name: "Bash",
						input: {
							command: `bun test src/foo.test.ts && echo ${"x".repeat(150)}\necho second`,
						},
					},
				],
			},
		},
	]
		.map((e) => JSON.stringify(e))
		.join("\n");
	f.as("work-1", `printf '%s\\n' '${events}' | sed "s|__CWD__|$PWD|"\n`);
	const lines: string[] = [];
	const summary = await f.run({ progress: (l) => lines.push(l) });
	assert.equal(summary.status, "ok");
	const work = lines.filter((l) => l.startsWith("work-1"));
	assert.equal(work[0], "work-1 (claude-sonnet-5-5) started…");
	assert.equal(work[1], "work-1  Edit src/x.ts");
	assert.equal(work[2].length, 100);
	assert.ok(
		work[2].startsWith("work-1  Bash bun test src/foo.test.ts && echo xxx"),
	);
	assert.ok(work[2].endsWith("…"));
	assert.match(
		work[3],
		/^work-1 done: \d+s, \$0\.50 \(estimate on subscription\)$/,
	);
	assert.equal(work.length, 4);
	assert.ok(!lines.join("\n").includes("SECRET"));
	// Cost, turns and the result come from the result event, as with --output-format json.
	assert.deepStrictEqual(
		[summary.rows[0].cost_usd, summary.rows[0].num_turns],
		[0.5, 2],
	);
	assert.equal(f.read(f.runDir, "summaries", "work-1.md"), "done by work-1\n");
	const stage = f.read(f.runDir, "stages", "work-1.json");
	assert.deepStrictEqual(JSON.parse(stage), {
		type: "result",
		subtype: "success",
		is_error: false,
		num_turns: 2,
		result: "done by work-1",
		total_cost_usd: 0.5,
	});
	assert.ok(!stage.includes("SECRET"));
});

test("a failed or skipped agent says so on its line, and an API key run shows no estimate", async () => {
	const f = threeWorkers();
	f.as("work-1", "exit 1\n");
	const lines: string[] = [];
	await f.run({
		auth: { ANTHROPIC_API_KEY: "k" },
		progress: (l) => lines.push(l),
	});
	assert.match(
		lines.find((l) => l.startsWith("work-1 failed")) ?? "",
		/^work-1 failed: \d+s: .*exit 1/,
	);
	assert.ok(lines.includes("work-3 skipped: an agent it depends on failed"));
	assert.match(
		lines.find((l) => l.startsWith("work-2 done")) ?? "",
		/^work-2 done: \d+s, \$0\.50$/,
	);
});

// claude on PATH can be a wrapper script that doesn't exec: killing it leaves its child holding the pipes.
test("the timeout ends the wait even when a child of the process keeps the pipes open", async () => {
	const f = fixture();
	f.as("work-1", "sleep 5\n");
	const began = Date.now();
	const [row] = (await f.run({ timeoutMs: 200 })).rows;
	assert.ok(Date.now() - began < 3000, `waited ${Date.now() - began} ms`);
	assert.equal(row.status, "failed");
	assert.match(row.error ?? "", /SIGKILL/);
});

test("progress lines carry no terminal control characters and no heredoc body", async () => {
	const f = fixture();
	const events = [
		{
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						name: "Bash",
						input: { command: "echo \u001b]52;c;aGk=\u0007 done" },
					},
					{
						type: "tool_use",
						name: "Bash",
						input: {
							command:
								"cat > src/config.ts <<'EOF'\nexport const KEY = 'SECRET'\nEOF",
						},
					},
				],
			},
		},
	]
		.map((e) => JSON.stringify(e))
		.join("\n");
	f.as("work-1", `printf '%s\\n' '${events}'\n`);
	const lines: string[] = [];
	await f.run({ progress: (l) => lines.push(l) });
	const all = lines.join("\n");
	// C0 and C1 control characters, ESC (0x1b) among them, checked independently of run.ts.
	const control = (c: string) => {
		const n = c.charCodeAt(0);
		return n <= 0x1f || (n >= 0x7f && n <= 0x9f);
	};
	assert.ok(!lines.some((l) => [...l].some(control)), JSON.stringify(all));
	assert.ok(!all.includes("SECRET"));
	assert.ok(lines.includes("work-1  Bash cat > src/config.ts"), all);
});

test("a process that dies by a signal keeps its last stderr and result line", async () => {
	const f = fixture();
	f.as(
		"work-1",
		`printf '{"type":"result","subtype":"success","is_error":false,"num_turns":3,"result":"r","total_cost_usd":0.2}\\n'\nfor i in $(seq 1 2000); do echo "line $i of the crash report" >&2; done\nkill -ABRT $$\n`,
	);
	const [row] = (await f.run()).rows;
	assert.equal(row.status, "failed");
	assert.match(row.error ?? "", /SIGABRT/);
	assert.equal(row.cost_usd, 0.2);
	assert.match(
		f.read(f.runDir, "stages", "work-1.err"),
		/line 2000 of the crash report\n$/,
	);
});
