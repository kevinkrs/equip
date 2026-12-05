import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTasks } from "./task";

// Docker, the sandbox and two task images: run with BENCH_E2E=1 bun test bench/pilot.e2e.test.ts.
test("bench pilot on one Actual and one SWE-rebench task, with a gold fake, prints the four gates and passes", {
	skip: !process.env.BENCH_E2E,
	timeout: 60 * 60_000,
}, () => {
	const ids = ["actual-9576", "tox-dev__tox-3931"];
	const tasks = loadTasks().filter((t) => ids.includes(t.id));
	const tmp = mkdtempSync(join(tmpdir(), "orca-pilot-e2e-"));
	const fake = join(tmp, "claude");
	writeFileSync(
		fake,
		readFileSync(
			fileURLToPath(new URL("fake-claude.sh", import.meta.url)),
			"utf8",
		) + tasks.map((t) => `__PATCH__ ${t.id}\n${t.gold_patch}`).join(""),
	);
	chmodSync(fake, 0o755);
	const usage = join(tmp, "usage.json");
	writeFileSync(usage, '{"seven_day_pct": 5, "updated_at": "now"}');
	const armB = join(tmp, "arm-b.md");
	writeFileSync(armB, "Plan first.\n");
	const r = spawnSync(
		process.execPath,
		[
			"bench/cli.ts",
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
		],
		{ encoding: "utf8" },
	);
	console.log(r.stdout, r.stderr);
	assert.equal(r.status, 0);
	assert.match(r.stderr, /usage: seven_day_pct 5 \(updated_at now\), under 30/);
	assert.match(
		r.stderr,
		/plan: 2 tasks × 3 arms \(A, A-light, B\) × 1 rep = 6, \+ 2 extra reps of A on actual-9576 = 8 runs/,
	);
	assert.match(
		r.stdout,
		/^1\. gold: pass \(actual-9576 pass, tox-dev__tox-3931 pass\)$/m,
	);
	assert.match(r.stdout, /^2\. tokens within 2%: pass$/m);
	assert.match(
		r.stdout,
		/^3\. spread, A on actual-9576 × 3: resolved 3\/3, cost \$0\.0123 to \$0\.0123, tokens 7450 to 7450, wall /m,
	);
	assert.match(
		r.stdout,
		/^4\. cost per run: A mean \$0\.0123 total \$0\.0492 \(4 of 4 runs with a cost\); A-light mean \$0\.0123 total \$0\.0246 \(2 of 2 .*; B mean \$0\.0123 total \$0\.0246 \(2 of 2/m,
	);
});
