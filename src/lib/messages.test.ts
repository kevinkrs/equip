import assert from "node:assert";
import { test } from "node:test";
import { tooLight } from "../../convex/messages";

// No Convex test harness is installed, so the handler runs against a stand-in for ctx.db.
test("Setup was too light sets tooLight on the triage row and nothing else", async () => {
	const patches: unknown[][] = [];
	const ctx = { db: { patch: async (...a: unknown[]) => patches.push(a) } };
	const { _handler } = tooLight as unknown as {
		_handler: (ctx: unknown, args: { id: string }) => Promise<unknown>;
	};
	await _handler(ctx, { id: "row-1" });
	assert.deepEqual(patches, [["row-1", { tooLight: true }]]);
});
