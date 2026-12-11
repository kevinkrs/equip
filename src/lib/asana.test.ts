import assert from "node:assert";
import { test } from "node:test";
import { taskGid, taskUrl, ticketText } from "./asana";

test("taskGid reads the task id from Asana URLs only", () => {
	assert.equal(taskGid("https://app.asana.com/0/111/222"), "222");
	assert.equal(taskGid("https://app.asana.com/0/111/222/f"), "222");
	assert.equal(
		taskGid("https://app.asana.com/1/9/project/111/task/222?focus=true"),
		"222",
	);
	assert.equal(taskGid("Fix the typo on the pricing page"), undefined);
	assert.equal(taskGid("https://example.com/0/111/222"), undefined);
});

test("ticketText resolves the demo tasks locally and passes plain text through", async () => {
	assert.match(
		await ticketText(taskUrl("1003")),
		/^Introduce Plus subscription/,
	);
	assert.equal(await ticketText("plain ticket"), "plain ticket");
});

const TOKEN = "asana-test-token";
// A fake Asana API: records each request and answers with the given status and body.
const asana = (status: number, body: unknown) => {
	const calls: { url: string; auth: string | null }[] = [];
	const fetcher = (async (url: string, init?: RequestInit) => {
		calls.push({
			url,
			auth: new Headers(init?.headers).get("authorization"),
		});
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	return { calls, fetcher };
};

test("a real task link is fetched from the Asana API with ASANA_TOKEN", async () => {
	const { calls, fetcher } = asana(200, {
		data: { name: "Export cases", notes: "Add a CSV export." },
	});
	const url =
		"https://app.asana.com/1/9/project/111/task/1209876543210?focus=true";
	assert.equal(
		await ticketText(url, { ASANA_TOKEN: TOKEN }, fetcher),
		"Export cases\n\nAdd a CSV export.",
	);
	assert.deepEqual(calls, [
		{
			url: "https://app.asana.com/api/1.0/tasks/1209876543210?opt_fields=name,notes",
			auth: `Bearer ${TOKEN}`,
		},
	]);
});

test("without ASANA_TOKEN a real task link fails before any request and says what to do", async () => {
	const { calls, fetcher } = asana(200, {});
	await assert.rejects(
		ticketText(taskUrl("1209876543210"), {}, fetcher),
		/^Error: Set ASANA_TOKEN \(an Asana personal access token\) in ~\/\.equip\/\.env, or paste the ticket text\.$/,
	);
	assert.equal(calls.length, 0);
});

test("an Asana error names the status, the task and what to do, never the token", async () => {
	for (const [status, hint] of [
		[401, "check ASANA_TOKEN"],
		[403, "check ASANA_TOKEN"],
		[404, "no such task, or the token's user can't see it"],
		[429, "Asana is busy or down, try again later"],
		[503, "Asana is busy or down, try again later"],
	] as const) {
		const { fetcher } = asana(status, { errors: [{ message: "nope" }] });
		const e = await ticketText(
			taskUrl("1209876543210"),
			{ ASANA_TOKEN: TOKEN },
			fetcher,
		).catch((e: Error) => e);
		assert.ok(e instanceof Error);
		assert.equal(
			e.message,
			`Asana answered ${status} for task 1209876543210: ${hint}. Or paste the ticket text.`,
		);
	}
});

test("an Asana answer without a name and notes is an error", async () => {
	const { fetcher } = asana(200, { data: { gid: "1" } });
	await assert.rejects(
		ticketText(taskUrl("1209876543210"), { ASANA_TOKEN: TOKEN }, fetcher),
		/Asana sent no name and notes for task 1209876543210/,
	);
});

test("an unreachable Asana fails with the task and the way out; no redirect, a stall is cut off, and the runtime's message is never shown", async () => {
	let init: RequestInit | undefined;
	// A runtime can quote the request's headers in its error, the bearer token included.
	const down = (async (_url: string, i?: RequestInit) => {
		init = i;
		throw new TypeError(`invalid header value "Bearer ${TOKEN}"`);
	}) as typeof fetch;
	const e = await ticketText(
		taskUrl("1209876543210"),
		{ ASANA_TOKEN: TOKEN },
		down,
	).catch((e: Error) => e);
	assert.ok(e instanceof Error);
	assert.equal(
		e.message,
		"Could not reach Asana (TypeError) for task 1209876543210. Paste the ticket text instead.",
	);
	assert.ok(init?.signal instanceof AbortSignal);
	assert.equal(init?.redirect, "error");
});
