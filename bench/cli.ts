import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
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

// bun bench gold [--tasks a,b]           gold check: test patch fails before, gold + test patch passes after
// bun bench import actual <pr>           write bench/tasks/actual-<pr>.json from a merged actualbudget/actual PR
// The 3 SWE-rebench manifests are rows of nebius/SWE-rebench-leaderboard, committed as-is.
const usage = "Usage: bench gold [--tasks a,b] | bench import actual <pr>";

const DOCKERFILE = new URL("images/actual/Dockerfile", import.meta.url)
	.pathname;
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

/** Applies a patch in a fresh offline container, then runs the task's test_cmd. */
const runTests = (t: Task, patch: string) => {
	const { out, err, code } = sh(
		[
			"docker",
			"run",
			"--rm",
			"-i",
			"--network",
			"none",
			...platform(t),
			t.image,
			"bash",
			"-c",
			`git apply - || { echo "patch did not apply" >&2; exit 97; }\n${t.test_cmd}`,
		],
		patch,
	);
	// A patch that does not apply is a broken task, never a "fails before".
	if (code === 97) throw new Error(`${t.id}: ${err.trim().slice(-1000)}`);
	return parseResults(t.source, `${out}\n${err}`);
};

/** Seconds cover the two test containers only, not an image build or pull. */
const gold = (t: Task): GoldRow => {
	let start = performance.now();
	let check = { before: false, after: false };
	try {
		ensureImage(t);
		start = performance.now();
		const before = runTests(t, t.test_patch);
		const after = runTests(t, t.gold_patch + t.test_patch);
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

const importActual = (pr: string) => {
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
	// The linked issue is the closest thing to a ticket; without one, the PR text stands in.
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
	const text = issues.length
		? issues.map((i) => `${i.title}\n\n${i.body}`).join("\n\n")
		: `${meta.title}\n\n${meta.body ?? ""}`;
	const draft: Task = {
		id,
		source: "actual",
		repo,
		base_commit: meta.base.sha,
		problem_statement: text.replace(/<!--[\s\S]*?-->/g, "").trim(),
		gold_patch: source,
		test_patch: test,
		fail_to_pass: ["pending"],
		pass_to_pass: [],
		test_cmd: `cd packages/${pkg} && ${ACTUAL_TEST_ENV[pkg]}yarn vitest run --reporter=json --outputFile=/tmp/vitest.json ${files.join(" ")}; cat /tmp/vitest.json`,
		image: `orca-bench/actual:${meta.base.sha.slice(0, 12)}`,
		scored: true,
	};
	ensureImage(draft);
	const before = runTests(draft, test);
	const after = runTests(draft, source + test);
	const picked = selectTests(before, after);
	if (!picked.fail_to_pass.length)
		throw new Error(`#${pr}: no test fails before and passes after`);
	write({ ...draft, ...picked });
};

const args = (() => {
	try {
		return parseArgs({
			options: { tasks: { type: "string" } },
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
		const want = args?.values.tasks?.split(",").filter(Boolean);
		const all = loadTasks();
		const unknown = want?.filter((id) => !all.some((t) => t.id === id)) ?? [];
		if (unknown.length) throw new Error(`Unknown tasks: ${unknown.join(", ")}`);
		const rows: GoldRow[] = [];
		for (const t of all.filter((t) => !want || want.includes(t.id)))
			rows.push(gold(t));
		const { text, ok } = goldTable(rows);
		console.log(text);
		if (!ok) process.exitCode = 1;
	} else if (
		command === "import" &&
		rest[0] === "actual" &&
		/^\d+$/.test(rest[1] ?? "") &&
		rest.length === 2
	) {
		importActual(rest[1]);
	} else {
		console.error(usage);
		process.exitCode = 2;
	}
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
}
