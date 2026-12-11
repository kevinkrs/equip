import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Input } from "#/lib/session-triage";
import {
	ARMS,
	benchRun,
	CSV_HEADER,
	csvLine,
	execArgs,
	planArm,
	planEquip,
	planRuns,
	prepare,
	readCopied,
	redact,
	redactRunFiles,
	redactTree,
	TRIAGE_DIR,
	takePatch,
} from "./run";
import type { Task } from "./task";

test("credential values are redacted from run output, and the redaction is reported", () => {
	const secret = "sk-ant-oat01-real";
	assert.deepEqual(redact(`a ${secret} b ${secret}`, [secret]), {
		text: "a [REDACTED] b [REDACTED]",
		seen: true,
	});
	assert.deepEqual(redact("clean", [secret]), { text: "clean", seen: false });
	assert.deepEqual(redact("clean", []), { text: "clean", seen: false });
});

test("the proxy log and every otel file, rotated ones too, are redacted in place, and the run notes it", () => {
	const secret = "sk-ant-oat01-secret";
	const dir = mkdtempSync(join(tmpdir(), "equip-redact-"));
	const rotated = join(dir, "otel", "otel-2026-12-05T18-00-00.000.jsonl");
	mkdirSync(join(dir, "otel"));
	writeFileSync(join(dir, "proxy-access.log"), `GET http://x/${secret} 403\n`);
	writeFileSync(join(dir, "otel", "otel.jsonl"), "clean\n");
	writeFileSync(rotated, `{"body":"${secret}"}\n`);
	assert.equal(redactRunFiles(dir, [secret]), true);
	assert.equal(
		readFileSync(join(dir, "proxy-access.log"), "utf8"),
		"GET http://x/[REDACTED] 403\n",
	);
	assert.equal(readFileSync(rotated, "utf8"), '{"body":"[REDACTED]"}\n');
	assert.equal(
		readFileSync(join(dir, "otel", "otel.jsonl"), "utf8"),
		"clean\n",
	);
	assert.equal(redactRunFiles(dir, [secret]), false);
	const empty = mkdtempSync(join(tmpdir(), "equip-empty-"));
	assert.equal(redactRunFiles(empty, [secret]), false);
});

test("a failing or throwing diff step gives a patch error, not a thrown run", () => {
	const dir = mkdtempSync(join(tmpdir(), "equip-patch-"));
	const ok = () => ({ code: 0, err: "" });
	const write = (_inside: string, to: string) =>
		writeFileSync(to, "diff --git a/x b/x\n");
	assert.deepEqual(takePatch(ok, write, dir, "base"), {
		patch: "diff --git a/x b/x\n",
	});
	const timedOut = () => {
		throw new Error("spawnSync docker ETIMEDOUT");
	};
	assert.deepEqual(takePatch(timedOut, write, dir, "base"), {
		error: "spawnSync docker ETIMEDOUT",
	});
	const fails = () => ({ code: 128, err: "fatal: bad object base\n" });
	assert.deepEqual(takePatch(fails, write, dir, "base"), {
		error: "fatal: bad object base",
	});
	const cpThrows = () => {
		throw new Error("docker cp exited 1");
	};
	assert.deepEqual(takePatch(ok, cpThrows, dir, "base"), {
		error: "docker cp exited 1",
	});
	assert.deepEqual(
		takePatch(ok, () => {}, dir, "base"),
		{
			error: "the diff file was not a file",
		},
	);
	// Arm D leaves Equip's own .equip/ out of both the add and the diff.
	const calls: string[][] = [];
	const seen = (args: string[]) => {
		calls.push(args);
		return { code: 0, err: "" };
	};
	takePatch(seen, write, dir, "base", [".equip"]);
	for (const args of calls)
		assert.deepEqual(args.slice(-3), ["--", ".", ":(exclude).equip"]);
	assert.equal(calls.length, 2);
});

test("a copied report counts only as a regular file, not a symlink, a directory or nothing", () => {
	const d = mkdtempSync(join(tmpdir(), "equip-copied-"));
	writeFileSync(join(d, "real.json"), "{}");
	symlinkSync(join(d, "real.json"), join(d, "link.json"));
	mkdirSync(join(d, "dir.json"));
	assert.equal(readCopied(join(d, "real.json")), "{}");
	assert.equal(readCopied(join(d, "link.json")), undefined);
	assert.equal(readCopied(join(d, "dir.json")), undefined);
	assert.equal(readCopied(join(d, "missing.json")), undefined);
});

const task: Task = {
	id: "actual-1",
	source: "actual",
	repo: "actualbudget/actual",
	base_commit: "abc",
	problem_statement: "Fix the totals",
	gold_patch: "",
	test_patch: "",
	fail_to_pass: ["x"],
	pass_to_pass: [],
	test_cmd: "true",
	image: "orca-bench/actual:abc",
	scored: true,
};
const run = {
	task,
	rep: 2,
	runId: "r1",
	cwd: "/repo",
	armPrompt: "Plan first.",
};
const tmp = mkdtempSync(join(tmpdir(), "equip-run-"));
const armB = join(tmp, "AGENTS.md");
writeFileSync(armB, "Plan first.\n");
const empty = join(tmp, "empty.md");
writeFileSync(empty, " \n");

test("a run plan is every task × arm × rep, then the spread's extra reps when its task and arm are in the run", () => {
	const tasks = ["a", "b"].map((id) => ({ ...task, id }));
	const spread = { task: "b", arm: "A", reps: 3 };
	const cells = planRuns({ arms: ["A", "B"], tasks, reps: 1, spread });
	assert.deepEqual(
		cells.map((c) => `${c.t.id}/${c.arm}/${c.rep}`),
		["a/A/1", "a/B/1", "b/A/1", "b/B/1", "b/A/2", "b/A/3"],
	);
	assert.equal(
		planRuns({ arms: ["B"], tasks, reps: 1, spread }).length,
		2,
		"spread arm not in the run",
	);
	assert.equal(
		planRuns({ arms: ["A"], tasks, reps: 1, spread: { ...spread, task: "c" } })
			.length,
		2,
		"spread task not in the run",
	);
});

test("the marker plan is Haiku with the marker prompt appended, no tools and one turn, and no arm takes it", () => {
	const p = planArm({ ...run, arm: "A", marker: "Plan first.\nMarker: n1" });
	const at = (flag: string) => p.argv[p.argv.indexOf(flag) + 1];
	assert.equal(at("--model"), "claude-haiku-5-5");
	assert.equal(at("--tools"), "");
	assert.equal(at("--max-turns"), "1");
	assert.equal(
		p.files[at("--append-system-prompt-file")],
		"Plan first.\nMarker: n1\n",
	);
	assert.throws(
		() => prepare({ arms: ["marker"], tasks: [], reps: 1, timeout: 1 }),
		/Unknown arms: marker/,
	);
});

test("arms pin their models, and only B appends a prompt", () => {
	assert.deepEqual(
		Object.fromEntries(Object.entries(ARMS).map(([k, a]) => [k, a.model])),
		{
			A: "claude-sonnet-5-5",
			"A-light": "claude-haiku-5-5",
			B: "claude-sonnet-5-5",
			C: "claude-fable-5-2",
			D: "equip",
			"D-tier": "equip",
			"D-triage": "equip",
			E: "claude-opus-5-5",
			P: "claude-opus-5-5",
			H: "claude-opus-5-5",
		},
	);
	const b = planArm({ ...run, arm: "B" });
	const file = b.argv[b.argv.indexOf("--append-system-prompt-file") + 1];
	assert.equal(b.files[file], "Plan first.\n");
	for (const arm of ["A", "A-light", "C"]) {
		const p = planArm({ ...run, arm });
		assert.ok(!p.argv.includes("--append-system-prompt-file"), arm);
		assert.equal(p.argv[p.argv.indexOf("--model") + 1], ARMS[arm].model);
	}
});

test("arm E is an Opus lead running /equip with the plugin, the Agent tool, a spend cap and the headless rules", () => {
	const p = planArm({ ...run, arm: "E" });
	const at = (flag: string) => p.argv[p.argv.indexOf(flag) + 1];
	assert.equal(at("--model"), "claude-opus-5-5");
	assert.equal(at("--tools"), "Read,Grep,Glob,Edit,Write,Bash,Agent");
	assert.equal(at("--plugin-dir"), "/bench/plugin");
	assert.equal(at("--max-budget-usd"), "12");
	assert.ok(p.stdin.startsWith(`/equip:equip ${task.problem_statement}`));
	assert.match(
		p.files[at("--append-system-prompt-file")],
		/Skip steps 3 and 4.*equip plan - < \/bench\/triage\.json.*answered yes/s,
	);
	// The prompt names the skill's steps by number: step 5 must still be the first one after the plan.
	assert.match(
		readFileSync(
			join(TRIAGE_DIR, "../../../plugin/skills/equip/SKILL.md"),
			"utf8",
		),
		/\n5\. Show the user the plan's `summary`/,
	);
});

test("arm P is plain Opus on the ticket alone: the Agent tool and arm E's spend cap, no plugin, no prompt", () => {
	const p = planArm({ ...run, arm: "P" });
	const e = planArm({ ...run, arm: "E" });
	const at = (q: typeof p, flag: string) => q.argv[q.argv.indexOf(flag) + 1];
	for (const flag of ["--model", "--tools", "--max-budget-usd", "--max-turns"])
		assert.equal(at(p, flag), at(e, flag), flag);
	assert.ok(!p.argv.includes("--plugin-dir"));
	assert.ok(!p.argv.includes("--append-system-prompt-file"));
	assert.equal(p.stdin, task.problem_statement);
});

test("arm E is refused for a task without a fixed triage, and both epics have one equip plan accepts", () => {
	assert.throws(
		() =>
			prepare({
				arms: ["E"],
				tasks: [{ ...task, id: "no-such-task" }],
				reps: 1,
				timeout: 1,
				claudeBin: armB,
			}),
		/arm E has no fixed triage for no-such-task/,
	);
	for (const id of ["actual-8878", "wagtail-14477"])
		Input.parse(
			JSON.parse(readFileSync(join(TRIAGE_DIR, `${id}.json`), "utf8")),
		);
});

test("a run is refused for an unknown arm, arm B without its file, or an empty arm B file", () => {
	const base = { arms: ["A"], tasks: [], reps: 1, timeout: 1 };
	assert.throws(
		() => prepare({ ...base, arms: ["A", "Z"] }),
		/Unknown arms: Z/,
	);
	assert.throws(() => prepare({ ...base, arms: ["B"] }), /arm B needs/);
	assert.throws(
		() => prepare({ ...base, arms: ["B"], armBFile: empty }),
		/is empty/,
	);
});

test("a repeated arm runs once, and arm B's file is read once with its sha256", () => {
	const p = prepare({
		arms: ["B", "A", "B"],
		tasks: [],
		reps: 1,
		timeout: 1,
		armBFile: armB,
		claudeBin: armB,
	});
	assert.deepEqual(p.arms, ["B", "A"]);
	assert.deepEqual(p.armFile, {
		text: "Plan first.\n",
		// printf 'Plan first.\n' | shasum -a 256
		sha256: "0fd853516fd636a538832a8c523c254fe7d9764be1d1cb683d0c2f3cc1fffbad",
	});
});

test("the credential is checked before any image build, and a fake claude gets none", async () => {
	const saved = process.env.BENCH_CREDENTIAL;
	delete process.env.BENCH_CREDENTIAL;
	try {
		// The image doesn't exist: reaching agentImage would try a docker build.
		await assert.rejects(
			benchRun({
				arms: ["A"],
				tasks: [{ ...task, image: "orca-bench/none:missing" }],
				reps: 1,
				timeout: 1,
			}),
			/BENCH_CREDENTIAL is empty/,
		);
		const base = { arms: ["A"], tasks: [], reps: 1, timeout: 1 };
		assert.deepEqual(prepare({ ...base, claudeBin: armB }).credential, {});
		process.env.BENCH_CREDENTIAL = "sk-ant-oat01-fake";
		assert.deepEqual(prepare(base).credential, {
			CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake",
		});
		assert.match(
			prepare(base).notice,
			/CLAUDE_CODE_OAUTH_TOKEN from BENCH_CREDENTIAL.*exported.*beats \.env\.bench/,
		);
		process.env.BENCH_CREDENTIAL = "sk-ant-api03-fake";
		assert.match(prepare(base).notice, /ANTHROPIC_API_KEY .*per token/);
	} finally {
		if (saved === undefined) delete process.env.BENCH_CREDENTIAL;
		else process.env.BENCH_CREDENTIAL = saved;
	}
});

test("a run plan sends the problem statement on stdin, caps turns, and tags telemetry by run, arm, task and rep", () => {
	const p = planArm({ ...run, arm: "A-light" });
	assert.equal(p.stdin, "Fix the totals");
	assert.equal(p.cwd, "/repo");
	assert.equal(p.argv[p.argv.indexOf("--max-turns") + 1], "100");
	assert.equal(
		p.env.OTEL_RESOURCE_ATTRIBUTES,
		"bench.run_id=r1,bench.arm=A-light,bench.task=actual-1,bench.rep=2",
	);
	assert.match(p.env.CLAUDE_CONFIG_DIR, /^\/home\/agent\//);
});

test("a CSV row follows the header, with known_easy false unless the manifest says so", () => {
	assert.equal(
		CSV_HEADER,
		"run_id,task,source,scored,known_easy,arm,rep,model,resolved,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_cost_usd,num_turns,wall_seconds,exit_code,cross_check",
	);
	const row = {
		run_id: "r1",
		task,
		arm: "A",
		rep: 1,
		resolved: true,
		result: {
			total_cost_usd: 0.5,
			num_turns: 7,
			modelUsage: {
				"claude-sonnet-5-5": {
					inputTokens: 10,
					outputTokens: 20,
					cacheReadInputTokens: 30,
					cacheCreationInputTokens: 40,
				},
				"claude-haiku-5-5": {
					inputTokens: 1,
					outputTokens: 2,
					cacheReadInputTokens: 3,
					cacheCreationInputTokens: 4,
				},
			},
		},
		wall_seconds: 12.345,
		exit_code: 0,
	};
	assert.equal(
		csvLine(row),
		"r1,actual-1,actual,true,false,A,1,claude-sonnet-5-5,true,11,22,33,44,0.5,7,12.3,0,",
	);
	assert.equal(
		csvLine({ ...row, task: { ...task, known_easy: true }, result: undefined }),
		"r1,actual-1,actual,true,true,A,1,claude-sonnet-5-5,true,,,,,,,12.3,0,",
	);
});

test("arm D triages with web search off and its own service name, then runs the setup", () => {
	const { id, steps } = planEquip({
		arm: "D",
		task,
		rep: 2,
		runId: "2026-12-06T10-00-00-000Z",
		seam: false,
		fake: false,
	});
	assert.equal(id, "2026-12-06T10-00-00-000Z-actual-1-D-2");
	assert.deepEqual(
		steps.map((s) => s.name),
		["triage", "run"],
	);
	const [triage, run] = steps;
	assert.deepEqual(triage.argv, [
		"/bench/bin/equip",
		"triage",
		"--out",
		"/bench/equip/setup.json",
		"--",
		task.problem_statement,
	]);
	assert.equal(triage.env.EQUIP_WEB_SEARCH, "false");
	assert.equal(triage.env.OTEL_SERVICE_NAME, `equip-triage-${id}`);
	assert.equal(
		triage.env.OTEL_EXPORTER_OTLP_ENDPOINT,
		"http://equip-bench-otel:4318",
	);
	assert.deepEqual(run.argv, [
		"/bench/bin/equip",
		"run",
		"/bench/equip/setup.json",
		"--record-root",
		"/bench/equip/runs",
		"--run-id",
		id,
	]);
	assert.equal(run.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
});

test("D-triage only triages, with the same triage step as D", () => {
	const plan = (arm: string) =>
		planEquip({ arm, task, rep: 1, runId: "r1", seam: false, fake: false });
	const { steps } = plan("D-triage");
	assert.deepEqual(
		steps.map((s) => s.name),
		["triage"],
	);
	const [triage] = plan("D").steps;
	assert.deepEqual(steps[0].argv, triage.argv);
	assert.equal(steps[0].env.EQUIP_WEB_SEARCH, "false");
});

test("D-tier with the setup seam and a fake claude skips triage and finds the fake first on PATH", () => {
	const { id, steps } = planEquip({
		arm: "D-tier",
		task,
		rep: 1,
		runId: "r1",
		seam: true,
		fake: true,
	});
	assert.equal(steps.length, 1);
	assert.deepEqual(steps[0].argv, [
		"sh",
		"-c",
		'PATH=/bench/bin:$PATH exec "$@"',
		"sh",
		"/bench/bin/equip",
		"run",
		"/bench/equip/setup.json",
		"--record-root",
		"/bench/equip/runs",
		"--run-id",
		id,
		"--tier-only",
	]);
});

test("a container exec passes the credential by name only", () => {
	const args = execArgs({
		name: "c1",
		cwd: "/app",
		env: { EQUIP_WEB_SEARCH: "false" },
		credential: ["ANTHROPIC_API_KEY"],
		timeout: 60,
		argv: ["/bench/bin/equip", "run"],
	});
	assert.deepEqual(args, [
		"exec",
		"-i",
		"-u",
		"agent",
		"-w",
		"/app",
		"-e",
		"EQUIP_WEB_SEARCH=false",
		"-e",
		"ANTHROPIC_API_KEY",
		"c1",
		"timeout",
		"-k",
		"10",
		"60",
		"/bench/bin/equip",
		"run",
	]);
});

test("arm D needs an API key for triage, and a fake claude needs the setup seam", () => {
	const base = { tasks: [], reps: 1, timeout: 1 };
	assert.throws(
		() => prepare({ ...base, arms: ["D"], claudeBin: armB }),
		/arm D with --claude-bin needs --setup/,
	);
	assert.equal(
		prepare({ ...base, arms: ["D-tier"], claudeBin: armB, setup: armB })
			.arms[0],
		"D-tier",
	);
	const saved = process.env.BENCH_CREDENTIAL;
	process.env.BENCH_CREDENTIAL = "sk-ant-oat01-x";
	try {
		assert.throws(
			() => prepare({ ...base, arms: ["D"] }),
			/arm D needs an API key/,
		);
	} finally {
		if (saved === undefined) delete process.env.BENCH_CREDENTIAL;
		else process.env.BENCH_CREDENTIAL = saved;
	}
});

test("a run whose D cells would share an equip run id is refused", () => {
	const tasks = ["a.b", "a-b"].map((id) => ({ ...task, id }));
	assert.throws(
		() => planRuns({ arms: ["D"], tasks, reps: 1 }),
		/a\.b\/D\/1 and a-b\/D\/1 share the equip run id/,
	);
	assert.equal(planRuns({ arms: ["A"], tasks, reps: 1 }).length, 2);
});

test("redacting a copied record leaves host files behind its symlinks alone", () => {
	const host = mkdtempSync(join(tmpdir(), "equip-host-"));
	writeFileSync(join(host, "secret.txt"), "key sk-ant-fake-123\n");
	const record = mkdtempSync(join(tmpdir(), "equip-record-"));
	writeFileSync(join(record, "log.txt"), "saw sk-ant-fake-123\n");
	mkdirSync(join(record, "runs"));
	writeFileSync(join(record, "runs", "deep.txt"), "sk-ant-fake-123\n");
	symlinkSync(join(host, "secret.txt"), join(record, "file-link"));
	symlinkSync(host, join(record, "dir-link"));
	assert.equal(redactTree(record, ["sk-ant-fake-123"]), true);
	assert.doesNotMatch(readFileSync(join(record, "log.txt"), "utf8"), /sk-ant/);
	assert.doesNotMatch(
		readFileSync(join(record, "runs", "deep.txt"), "utf8"),
		/sk-ant/,
	);
	assert.equal(
		readFileSync(join(host, "secret.txt"), "utf8"),
		"key sk-ant-fake-123\n",
	);
});
