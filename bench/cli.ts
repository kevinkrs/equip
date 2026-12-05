import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
	actualImage,
	DOCKERFILE,
	type GoldRow,
	goldCheck,
	goldTable,
	isExcluded,
	loadTasks,
	parseResults,
	selectTests,
	splitPatch,
	TASKS_DIR,
	type Task,
	TaskSchema,
} from "./task";

// bun bench gold [--tasks a,b] [--timeout s]        gold check: test patch fails before, gold + test patch passes after
// bun bench import actual <pr>           write bench/tasks/actual-<pr>.json from a merged actualbudget/actual PR
// bun bench sandbox-check                runs bench/sandbox-check.ts (E8b egress and collector check)
// The 3 SWE-rebench manifests are rows of nebius/SWE-rebench-leaderboard, committed as-is.
const usage =
	"Usage: bench gold [--tasks a,b] [--timeout seconds] | bench import actual <pr> | bench sandbox-check";

// Test env per Actual package, from each package's own "test" script.
const ACTUAL_TEST_ENV: Record<string, string> = {
	"loot-core": "ENV=node ",
	"desktop-client": "",
	"sync-server":
		"NODE_ENV=test NODE_OPTIONS='--experimental-vm-modules --trace-warnings' ",
};

const sh = (cmd: string[], input?: string) => {
	const [bin, ...argv] = cmd;
	const r = spawnSync(bin, argv, {
		input,
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
	if (r.error) throw r.error;
	return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
};
const must = (cmd: string[], input?: string) => {
	const r = sh(cmd, input);
	if (r.code)
		throw new Error(
			`${cmd.slice(0, 3).join(" ")} exited ${r.code}: ${r.err.slice(-2000)}`,
		);
	return r.out;
};

const platform = (t: Task) =>
	t.source === "swe-rebench" ? ["--platform", "linux/amd64"] : [];

/** Builds the Actual image or pulls the SWE-rebench one, unless it is already local. */
const ensureImage = (t: Task) => {
	if (!sh(["docker", "image", "inspect", t.image]).code) return;
	console.error(`${t.id}: getting image ${t.image}`);
	if (t.source === "swe-rebench")
		must(["docker", "pull", "-q", ...platform(t), t.image]);
	else
		must(
			[
				"docker",
				"build",
				"-q",
				"-t",
				t.image,
				"--build-arg",
				`BASE_COMMIT=${t.base_commit}`,
				"-",
			],
			readFileSync(DOCKERFILE, "utf8"),
		);
};

const DEFAULT_TIMEOUT = 600;
// spawnSync blocks the event loop, so a SIGINT is handled at the next yield, after the
// running container has finished and its finally has removed it. Only gold and import
// register this: sandbox-check has its own handler that tears the sandbox down.
const exitOnSigint = () => process.on("SIGINT", () => process.exit(130));
const yieldToSignals = () => new Promise((r) => setImmediate(r));

/**
 * Applies a patch in a fresh offline container, then runs the task's test_cmd, both under
 * `timeout` inside the container. The container is removed even when this throws.
 */
const runTests = (t: Task, patch: string, seconds = DEFAULT_TIMEOUT) => {
	const name = `orca-bench-${t.id}-${randomBytes(4).toString("hex")}`;
	try {
		const { out, err, code } = sh(
			[
				"docker",
				"run",
				"--rm",
				"-i",
				"--name",
				name,
				"--network",
				"none",
				"--memory",
				"4g",
				"--pids-limit",
				"1024",
				...platform(t),
				t.image,
				"timeout",
				"-k",
				"10",
				String(seconds),
				"bash",
				"-c",
				`git apply - || { echo "patch did not apply" >&2; exit 97; }\n${t.test_cmd}`,
			],
			patch,
		);
		if (code === 124) throw new Error(`${t.id}: timed out after ${seconds} s`);
		if (code === 137)
			throw new Error(`${t.id}: killed (timeout -k or out of memory)`);
		// A patch that does not apply is a broken task, never a "fails before".
		if (code === 97) throw new Error(`${t.id}: ${err.trim().slice(-1000)}`);
		return parseResults(t.source, `${out}\n${err}`);
	} finally {
		sh(["docker", "rm", "-f", name]);
	}
};

/** Seconds cover the two test containers only, not an image build or pull. */
const gold = async (t: Task, seconds?: number): Promise<GoldRow> => {
	let start = performance.now();
	let check = { before: false, after: false };
	try {
		ensureImage(t);
		start = performance.now();
		const before = runTests(t, t.test_patch, seconds);
		await yieldToSignals();
		const after = runTests(t, t.gold_patch + t.test_patch, seconds);
		check = goldCheck(t, before, after);
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
	}
	const row = {
		id: t.id,
		source: t.source,
		...check,
		seconds: (performance.now() - start) / 1000,
	};
	console.error(
		`${t.id}: before ${row.before ? "ok" : "WRONG"}, after ${row.after ? "ok" : "WRONG"}, ${row.seconds.toFixed(1)} s`,
	);
	return row;
};

const write = (t: Task) => {
	const file = `${TASKS_DIR}${t.id}.json`;
	writeFileSync(file, `${JSON.stringify(TaskSchema.parse(t), null, "\t")}\n`);
	console.log(
		`Wrote ${file}: ${t.fail_to_pass.length} fail_to_pass, ${t.pass_to_pass.length} pass_to_pass`,
	);
};

const gh = (path: string, accept = "application/vnd.github+json") =>
	must(["gh", "api", "-H", `Accept: ${accept}`, path]);

const importActual = async (pr: string) => {
	const id = `actual-${pr}`;
	if (isExcluded(id))
		throw new Error(`#${pr} is a ticket-ladder PR (bench/tasks/excluded.json)`);
	const repo = "actualbudget/actual";
	const meta = JSON.parse(gh(`repos/${repo}/pulls/${pr}`));
	if (!meta.merged_at) throw new Error(`#${pr} is not merged`);
	const { source, test } = splitPatch(
		gh(`repos/${repo}/pulls/${pr}`, "application/vnd.github.diff"),
	);
	const testFiles = [...test.matchAll(/^diff --git a\/\S+ b\/(\S+)/gm)].map(
		(m) => m[1],
	);
	const pkgs = new Set(testFiles.map((f) => f.split("/")[1]));
	const [pkg] = pkgs;
	if (pkgs.size !== 1 || !(pkg in ACTUAL_TEST_ENV))
		throw new Error(
			`#${pr}: tests must sit in one known package, got ${[...pkgs]}`,
		);
	const files = testFiles.map((f) => f.slice(`packages/${pkg}/`.length));
	// A PR body describes the fix, so only a linked issue may seed the statement, and a
	// statement already in the manifest (written by hand) is kept on re-import.
	const file = `${TASKS_DIR}${id}.json`;
	const kept = existsSync(file)
		? TaskSchema.parse(JSON.parse(readFileSync(file, "utf8"))).problem_statement
		: "";
	const issues = JSON.parse(
		must([
			"gh",
			"api",
			"graphql",
			"-f",
			`query={repository(owner:"actualbudget",name:"actual"){pullRequest(number:${Number(pr)}){closingIssuesReferences(first:5){nodes{title body}}}}}`,
		]),
	).data.repository.pullRequest.closingIssuesReferences.nodes as {
		title: string;
		body: string;
	}[];
	const statement =
		kept ||
		issues
			.map((i) => `${i.title}\n\n${i.body}`)
			.join("\n\n")
			.replace(/<!--[\s\S]*?-->/g, "")
			.trim();
	if (!statement)
		console.error(`${id}: no linked issue; write problem_statement by hand`);
	const draft: Task = {
		id,
		source: "actual",
		repo,
		base_commit: meta.base.sha,
		problem_statement: statement,
		gold_patch: source,
		test_patch: test,
		fail_to_pass: ["pending"],
		pass_to_pass: [],
		test_cmd: `cd packages/${pkg} && ${ACTUAL_TEST_ENV[pkg]}yarn vitest run --reporter=json --outputFile=/tmp/vitest.json ${files.join(" ")}; cat /tmp/vitest.json`,
		image: actualImage(meta.base.sha),
		scored: true,
	};
	ensureImage(draft);
	const before = runTests(draft, test);
	await yieldToSignals();
	const after = runTests(draft, source + test);
	const picked = selectTests(before, after);
	if (!picked.fail_to_pass.length)
		throw new Error(`#${pr}: no test fails before and passes after`);
	write({ ...draft, ...picked });
};

const args = (() => {
	try {
		return parseArgs({
			options: { tasks: { type: "string" }, timeout: { type: "string" } },
			allowPositionals: true,
			strict: true,
		});
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
		return undefined;
	}
})();
const [command, ...rest] = args?.positionals ?? [];

try {
	if (command === "gold" && !rest.length) {
		exitOnSigint();
		const want = args?.values.tasks?.split(",").filter(Boolean);
		const all = loadTasks();
		const unknown = want?.filter((id) => !all.some((t) => t.id === id)) ?? [];
		if (unknown.length) throw new Error(`Unknown tasks: ${unknown.join(", ")}`);
		const seconds = Number(args?.values.timeout ?? DEFAULT_TIMEOUT);
		if (!(seconds > 0)) throw new Error("--timeout takes seconds");
		const rows: GoldRow[] = [];
		for (const t of all.filter((t) => !want || want.includes(t.id))) {
			await yieldToSignals();
			rows.push(await gold(t, seconds));
		}
		const { text, ok } = goldTable(rows);
		console.log(text);
		if (!ok) process.exitCode = 1;
	} else if (
		command === "import" &&
		rest[0] === "actual" &&
		/^\d+$/.test(rest[1] ?? "") &&
		rest.length === 2
	) {
		exitOnSigint();
		await importActual(rest[1]);
	} else if (command === "sandbox-check" && !rest.length) {
		await import("./sandbox-check");
	} else {
		console.error(usage);
		process.exitCode = 2;
	}
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
}
