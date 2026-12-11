import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTasks } from "./task";

// Docker, the sandbox and the task images: run with BENCH_E2E=1 bun test bench/pilot.e2e.test.ts.
const tmp = mkdtempSync(join(tmpdir(), "equip-pilot-e2e-"));
const fakeSource = fileURLToPath(new URL("fake-claude.sh", import.meta.url));
const usage = join(tmp, "usage.json");
writeFileSync(
	usage,
	JSON.stringify({ seven_day_pct: 5, updated_at: new Date().toISOString() }),
);
const armB = join(tmp, "arm-b.md");
writeFileSync(armB, "Plan first.\n");
const bench = (...args: string[]) =>
	spawnSync(process.execPath, ["bench/cli.ts", ...args], { encoding: "utf8" });

test("bench pilot on one Actual and one SWE-rebench task, with a gold fake, prints the four gates and passes", {
	skip: !process.env.BENCH_E2E,
	timeout: 60 * 60_000,
}, () => {
	const ids = ["actual-9576", "tox-dev__tox-3931"];
	const tasks = loadTasks().filter((t) => ids.includes(t.id));
	const fake = join(tmp, "claude");
	writeFileSync(
		fake,
		readFileSync(fakeSource, "utf8") +
			tasks.map((t) => `__PATCH__ ${t.id}\n${t.gold_patch}`).join(""),
	);
	chmodSync(fake, 0o755);
	const r = bench(
		"pilot",
		"--tasks",
		ids.join(","),
		"--usage-file",
		usage,
		"--arm-b-file",
		armB,
		"--claude-bin",
		fake,
		"--timeout",
		"300",
	);
	console.log(r.stdout, r.stderr);
	assert.equal(r.status, 0);
	assert.match(
		r.stderr,
		/usage: seven_day_pct 5, updated 0\.0 h ago, under 30/,
	);
	assert.match(
		r.stderr,
		/plan: 2 tasks × 3 arms \(A, A-light, B\) × 1 rep = 6, \+ 2 extra reps of A on actual-9576 = 8 runs/,
	);
	assert.match(r.stdout, /^1\. gold: pass \(2 tasks\)$/m);
	assert.match(r.stdout, /^2\. tokens within 2%: pass$/m);
	// Costs and tokens come from the collector (bench/cost.ts), the fake's classifier event included.
	assert.match(
		r.stdout,
		/^3\. spread, A on actual-9576: pass \(3 of 3 runs with a cost\), resolved 3\/3, cost \$0\.0232 to \$0\.0232, tokens 11446 to 11446, wall /m,
	);
	assert.match(
		r.stdout,
		/^4\. cost per run \(rep 1\): A mean \$0\.0232 total \$0\.0464 \(2 of 2 runs with a cost\); A-light mean \$0\.0012 total \$0\.0024 \(2 of 2 runs with a cost\); B mean \$0\.0232 total \$0\.0464 \(2 of 2 runs with a cost\)$/m,
	);
});

test("bench marker with the fake, which answers the appended nonce in one turn, passes", {
	skip: !process.env.BENCH_E2E,
	timeout: 15 * 60_000,
}, () => {
	const r = bench(
		"marker",
		"--usage-file",
		usage,
		"--arm-b-file",
		armB,
		"--claude-bin",
		fakeSource,
	);
	console.log(r.stdout, r.stderr);
	assert.equal(r.status, 0);
	const [, nonce, file] =
		r.stdout.match(/^marker: pass, nonce (\w+), num_turns 1, .*, (\S+)$/m) ??
		[];
	assert.ok(nonce, r.stdout);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		nonce,
		pass: true,
		num_turns: 1,
	});
});
