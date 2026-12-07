import assert from "node:assert";
import { test } from "node:test";
import { recordTriage } from "./store";

// Stands in for a finished triage; recordTriage only reads these fields.
const done = {
	triage: { traceId: "t1" },
	hardness: { score: 1, label: "trivial" },
	setup: { summary: "1 worker" },
} as unknown as Awaited<ReturnType<Parameters<typeof recordTriage>[2]>>;

for (const url of ["http://127.0.0.1:9", "127.0.0.1:3210"])
	test(`with a warn callback, a Convex at ${url} that can't be used is one warning and the triage still returns`, async () => {
		const warnings: string[] = [];
		const t = await recordTriage(
			url,
			"ticket",
			async () => done,
			(m) => warnings.push(m),
		);
		assert.equal(t, done);
		assert.equal(warnings.length, 1);
		assert.match(
			warnings[0],
			/^warning {2}Could not record the triage in Convex at /,
		);
	});

test("without a warn callback (the web app), an unreachable Convex fails before the triage runs", async () => {
	let ran = false;
	await assert.rejects(
		recordTriage("http://127.0.0.1:9", "ticket", async () => {
			ran = true;
			return done;
		}),
	);
	assert.equal(ran, false);
});
