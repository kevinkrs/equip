import assert from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type CheckResult, checkModel } from "./check";

const KEY = "sk-test-SECRET-1234567890";

// A local fake of /v1/models. Each test sets `handle`; the server records every request it sees.
let handle: (url: URL) => Response | Promise<Response> = () =>
	new Response("unset", { status: 500 });
const seen: { url: URL; headers: Record<string, unknown> }[] = [];
const listen = async (server: Server) => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://x");
	seen.push({ url, headers: req.headers });
	const r = await handle(url);
	res.writeHead(r.status, Object.fromEntries(r.headers));
	res.end(await r.text());
});
const base = await listen(server);
after(() => server.close());

const anthropicPages = (pages: string[][]) => (url: URL) => {
	const after = url.searchParams.get("after_id");
	const i = after ? pages.findIndex((p) => p.at(-1) === after) + 1 : 0;
	const data = pages[i].map((id) => ({ id, type: "model" }));
	return Response.json({
		data,
		has_more: i < pages.length - 1,
		first_id: data[0]?.id ?? null,
		last_id: data.at(-1)?.id ?? null,
	});
};

test("an Anthropic key and model pass, following the list across pages, with the SDK's headers", async () => {
	seen.length = 0;
	handle = anthropicPages([
		["claude-a", "claude-b"],
		["claude-c"],
		["claude-sonnet-5-5"],
	]);
	const r = await checkModel({
		model: "anthropic:claude-sonnet-5-5",
		key: KEY,
		baseUrl: base,
	});
	assert.deepStrictEqual(r, { ok: true });
	assert.deepStrictEqual(
		seen.map((s) => s.url.pathname + s.url.search),
		[
			"/v1/models?limit=1000",
			"/v1/models?limit=1000&after_id=claude-b",
			"/v1/models?limit=1000&after_id=claude-c",
		],
	);
	assert.strictEqual(seen[0].headers.authorization, `Bearer ${KEY}`);
	assert.strictEqual(seen[0].headers["anthropic-version"], "2026-10-21");
});

const openaiList = (ids: string[]) => () =>
	Response.json({
		object: "list",
		data: ids.map((id) => ({ id, object: "model" })),
	});

test("an OpenAI-compatible base URL with /v1 is joined like the SDK, with or without a trailing slash", async () => {
	handle = openaiList(["llama3.2", "qwen3:8b"]);
	for (const baseUrl of [`${base}/v1`, `${base}/v1/`]) {
		seen.length = 0;
		const r = await checkModel({ model: "openai:qwen3:8b", key: KEY, baseUrl });
		assert.deepStrictEqual(r, { ok: true });
		assert.deepStrictEqual(
			seen.map((s) => s.url.pathname + s.url.search),
			["/v1/models"],
		);
		assert.strictEqual(seen[0].headers.authorization, `Bearer ${KEY}`);
		assert.strictEqual(seen[0].headers["anthropic-version"], undefined);
	}
});

test("a model missing from the whole list is unknown, with up to 3 close matches", async () => {
	handle = anthropicPages([
		["claude-sonnet-5-5", "claude-opus-5-5"],
		["claude-haiku-5-5", "claude-sonnet-5-2", "claude-sonnet-4-6", "gpt-x"],
	]);
	const r = await checkModel({
		model: "anthropic:claude-sonet-5-5",
		key: KEY,
		baseUrl: base,
	});
	assert.deepStrictEqual(r, {
		ok: false,
		kind: "unknown-model",
		message: 'Anthropic has no model "claude-sonet-5-5".',
		suggestions: [
			"claude-sonnet-5-5",
			"claude-sonnet-5-2",
			"claude-sonnet-4-6",
		],
	});
	// Ids that start with the typed one come first, then the nearest by edit distance.
	handle = openaiList([
		"qwen3:8b",
		"llama3.1:8b",
		"llama3.2",
		"deepseek-r1:70b",
	]);
	const p = await checkModel({
		model: "openai:llama3",
		key: KEY,
		baseUrl: `${base}/v1`,
	});
	assert.deepStrictEqual(p.ok === false && p.suggestions, [
		"llama3.2",
		"llama3.1:8b",
		"qwen3:8b",
	]);
});

test("a list that repeats its last page ends instead of looping", async () => {
	seen.length = 0;
	handle = () =>
		Response.json({ data: [{ id: "x" }], has_more: true, last_id: "x" });
	const r = await checkModel({ model: "anthropic:m", key: KEY, baseUrl: base });
	assert.strictEqual(r.ok === false && r.kind, "unknown-model");
	assert.strictEqual(seen.length, 2);
});

// Each answer the server can give, and the kind and message it maps to. Bodies echo the key.
const answers: [string, () => Response, string, string, string][] = [
	[
		"401",
		() => Response.json({ error: KEY }, { status: 401 }),
		"anthropic:m",
		"bad-key",
		"Anthropic rejected the key.",
	],
	[
		"403",
		() => Response.json({ error: KEY }, { status: 403 }),
		"anthropic:m",
		"no-access",
		"The key works but cannot list models.",
	],
	[
		"404",
		() => new Response(KEY, { status: 404 }),
		"openai:m",
		"bad-url",
		`${base} has no /v1/models route.`,
	],
	[
		"non-JSON",
		() => new Response(`<html>${KEY}</html>`),
		"openai:m",
		"bad-url",
		`${base} did not answer with a model list.`,
	],
	[
		"wrong shape",
		() => Response.json({ models: [KEY] }),
		"openai:m",
		"bad-url",
		`${base} did not answer with a model list.`,
	],
	[
		"429",
		() => new Response(KEY, { status: 429 }),
		"anthropic:m",
		"unavailable",
		"Anthropic answered 429; the key itself was not checked.",
	],
	[
		"503",
		() => new Response(KEY, { status: 503 }),
		"openai:m",
		"unavailable",
		`${base} answered 503; the key itself was not checked.`,
	],
];

for (const [name, answer, model, kind, message] of answers)
	test(`a ${name} answer is ${kind}`, async () => {
		handle = answer;
		const r = await checkModel({ model, key: KEY, baseUrl: base });
		assert.deepStrictEqual(r, { ok: false, kind, message });
	});

test("the key appears in no message, even when the server echoes it", async () => {
	const results: CheckResult[] = [];
	for (const [, answer, model] of answers) {
		handle = answer;
		results.push(await checkModel({ model, key: KEY, baseUrl: base }));
	}
	handle = openaiList(["other"]);
	results.push(
		await checkModel({ model: "openai:m", key: KEY, baseUrl: base }),
	);
	results.push(
		await checkModel({
			model: "openai:m",
			key: KEY,
			baseUrl: "http://127.0.0.1:1/v1",
		}),
	);
	assert.strictEqual(results.length, answers.length + 2);
	for (const r of results)
		assert.ok(!r.ok && !r.message.includes(KEY), JSON.stringify(r));
});

test("a closed port is refused, a slow server or a missing host is unreachable, and a non-URL is bad-url", async () => {
	const closed = createServer();
	const closedUrl = `${await listen(closed)}/v1`;
	await new Promise((done) => closed.close(done));
	handle = async () => {
		await sleep(300);
		return openaiList(["m"])();
	};
	const cases: [string, number | undefined, CheckResult][] = [
		[
			closedUrl,
			undefined,
			{
				ok: false,
				kind: "refused",
				message: `Nothing answers at ${closedUrl}.`,
			},
		],
		[
			`${base}/v1`,
			50,
			{
				ok: false,
				kind: "unreachable",
				message: `Could not reach ${base}/v1 in 0.05 s.`,
			},
		],
		[
			"http://orca-check.invalid/v1",
			undefined,
			{
				ok: false,
				kind: "unreachable",
				message: "Could not reach http://orca-check.invalid/v1.",
			},
		],
		[
			"localhost:11434/v1",
			undefined,
			{
				ok: false,
				kind: "bad-url",
				message: "localhost:11434/v1 is not an http(s) URL.",
			},
		],
		[
			"http//localhost/v1",
			undefined,
			{
				ok: false,
				kind: "bad-url",
				message: "http//localhost/v1 is not a URL.",
			},
		],
	];
	for (const [baseUrl, timeoutMs, want] of cases)
		assert.deepStrictEqual(
			await checkModel({ model: "openai:m", key: KEY, baseUrl, timeoutMs }),
			want,
		);
});
