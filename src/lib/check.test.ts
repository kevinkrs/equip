import assert from "node:assert";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { checkModel, isLocal, listModels, providerName } from "./check";

const KEY = "sk-test-SECRET-1234567890";

// A local fake of /v1/models. Each test sets `handle`; the server records every request it sees.
// A handler that returns nothing answers through `res` itself.
let handle: (
	url: URL,
	res: ServerResponse,
) => Response | undefined | Promise<Response> = () =>
	new Response("unset", { status: 500 });
const seen: { url: URL; headers: Record<string, unknown> }[] = [];
const listen = async (server: Server) => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://x");
	seen.push({ url, headers: req.headers });
	const r = await handle(url, res);
	if (!r) return;
	res.writeHead(r.status, Object.fromEntries(r.headers));
	res.end(await r.text());
});
const base = await listen(server);
after(() => {
	server.closeAllConnections();
	server.close();
});

const anthropicPages = (pages: string[][]) => (url: URL) => {
	const after = url.searchParams.get("after_id");
	const i = after ? pages.findIndex((p) => p.at(-1) === after) + 1 : 0;
	const data = pages[i].map((id) => ({ id, type: "model" }));
	return Response.json({
		data,
		has_more: i < pages.length - 1,
		last_id: data.at(-1)?.id ?? null,
	});
};
const openaiList = (ids: string[]) => () =>
	Response.json({
		object: "list",
		data: ids.map((id) => ({ id, object: "model" })),
	});
const list = (ids: string[], name = "Anthropic") => ({
	ok: true as const,
	ids,
	name,
});

test("an Anthropic key lists every page, with the SDK's headers", async () => {
	seen.length = 0;
	handle = anthropicPages([
		["claude-a", "claude-b"],
		["claude-c"],
		["claude-sonnet-5-5"],
	]);
	const r = await listModels({
		provider: "anthropic",
		key: KEY,
		baseUrl: base,
	});
	assert.deepStrictEqual(r, {
		ok: true,
		ids: ["claude-a", "claude-b", "claude-c", "claude-sonnet-5-5"],
		name: "Anthropic",
	});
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

test("an OpenAI-compatible base URL with /v1 is joined like the SDK, with or without a trailing slash or a query", async () => {
	handle = openaiList(["llama3.2", "qwen3:8b"]);
	for (const [baseUrl, path] of [
		[`${base}/v1`, "/v1/models"],
		[`${base}/v1/`, "/v1/models"],
		[`${base}/v1?api-version=1`, "/v1/models?api-version=1"],
	]) {
		seen.length = 0;
		const r = await listModels({ provider: "openai", key: KEY, baseUrl });
		assert.deepStrictEqual(r, {
			ok: true,
			ids: ["llama3.2", "qwen3:8b"],
			name: `${base}/v1`,
		});
		assert.deepStrictEqual(
			seen.map((s) => s.url.pathname + s.url.search),
			[path],
		);
		assert.strictEqual(seen[0].headers.authorization, `Bearer ${KEY}`);
		assert.strictEqual(seen[0].headers["anthropic-version"], undefined);
	}
});

test("a list that repeats its last page ends instead of looping", async () => {
	seen.length = 0;
	handle = () =>
		Response.json({ data: [{ id: "x" }], has_more: true, last_id: "x" });
	const r = await listModels({
		provider: "anthropic",
		key: KEY,
		baseUrl: base,
	});
	assert.deepStrictEqual(r, { ok: true, ids: ["x", "x"], name: "Anthropic" });
	assert.strictEqual(seen.length, 2);
});

test("the provider is named by its own name, a custom base URL by that URL without credentials", () => {
	assert.strictEqual(providerName("anthropic"), "Anthropic");
	assert.strictEqual(
		providerName("anthropic", "https://proxy.example/anthropic"),
		"Anthropic",
	);
	assert.strictEqual(providerName("openai"), "OpenAI");
	assert.strictEqual(
		providerName("openai", "https://api.openai.com/v1/"),
		"OpenAI",
	);
	assert.strictEqual(
		providerName("openai", `https://u:${KEY}@host.example/v1?key=${KEY}`),
		"https://host.example/v1",
	);
	assert.strictEqual(providerName("openai", KEY), "The base URL");
});

test("only loopback and wildcard hosts count as local", () => {
	for (const url of [
		"http://localhost:11434/v1",
		"http://127.0.0.1",
		"http://127.1",
		"http://[::1]:1234",
		"http://0.0.0.0:11434",
		"http://[::]",
	])
		assert.ok(isLocal(new URL(url)), url);
	for (const url of [
		"https://example.com",
		"https://api.openai.com/v1",
		"http://127.example.com",
	])
		assert.ok(!isLocal(new URL(url)), url);
});

test("a listed model passes, and so does an Ollama id whose :latest tag is listed", () => {
	assert.deepStrictEqual(
		checkModel(list(["claude-sonnet-5-5"]), "anthropic:claude-sonnet-5-5"),
		{ ok: true },
	);
	assert.deepStrictEqual(
		checkModel(list(["qwen3:latest"], "x"), "openai:qwen3"),
		{ ok: true },
	);
	assert.deepStrictEqual(
		checkModel(list(["qwen3:8b"], "x"), "openai:qwen3:8b"),
		{ ok: true },
	);
});

test("a model missing from the list is unknown, with up to 3 close matches, prefix matches first", () => {
	const ids = [
		"claude-sonnet-5-5",
		"claude-opus-5-5",
		"claude-haiku-5-5",
		"claude-sonnet-5-2",
		"claude-sonnet-4-6",
		"gpt-x",
	];
	assert.deepStrictEqual(checkModel(list(ids), "anthropic:claude-sonet-5-5"), {
		ok: false,
		kind: "unknown-model",
		message: 'Anthropic has no model "claude-sonet-5-5".',
		suggestions: [
			"claude-sonnet-5-5",
			"claude-sonnet-5-2",
			"claude-sonnet-4-6",
		],
	});
	// llama2 is 1 edit from llama3, the prefix match is 16 away, yet the prefix match comes first.
	const r = checkModel(
		list(["llama2", "llama3.1-instruct-70b"], "x"),
		"openai:llama3",
	);
	assert.deepStrictEqual(r.ok === false && r.suggestions, [
		"llama3.1-instruct-70b",
		"llama2",
	]);
	// Nothing close: no suggestions, so the copy drops its "Close matches" line.
	assert.deepStrictEqual(
		checkModel(list(["llama3.2", "qwen3:8b"], "x"), "openai:gpt-5"),
		{
			ok: false,
			kind: "unknown-model",
			message: 'x has no model "gpt-5".',
			suggestions: [],
		},
	);
});

const closed = createServer();
const closedOrigin = await listen(closed);
await new Promise((done) => closed.close(done));
const port = (origin: string) => origin.slice(origin.lastIndexOf(":"));

// Every failure: the answer, the base URL, and the kind and message it maps to. Bodies echo the key.
type Case = [
	string,
	typeof handle | null,
	"anthropic" | "openai",
	string,
	string,
	string,
	number?,
];
const cases: Case[] = [
	[
		"401",
		() => Response.json({ error: KEY }, { status: 401 }),
		"anthropic",
		base,
		"bad-key",
		"Anthropic rejected the key.",
	],
	[
		"403",
		() => Response.json({ error: KEY }, { status: 403 }),
		"anthropic",
		base,
		"no-access",
		"The key works but cannot list models.",
	],
	[
		"404",
		() => new Response(KEY, { status: 404 }),
		"openai",
		base,
		"bad-url",
		`${base} has no /v1/models route.`,
	],
	[
		"non-JSON",
		() => new Response(`<html>${KEY}</html>`),
		"openai",
		`${base}/v1`,
		"bad-url",
		`${base}/v1 has no /v1/models route.`,
	],
	[
		"wrong shape",
		() => Response.json({ models: [KEY] }),
		"openai",
		`${base}/v1`,
		"bad-url",
		`${base}/v1 has no /v1/models route.`,
	],
	[
		"429",
		() => new Response(KEY, { status: 429 }),
		"anthropic",
		base,
		"unavailable",
		"Anthropic answered 429; the key itself was not checked.",
	],
	[
		"503",
		() => new Response(KEY, { status: 503 }),
		"openai",
		`${base}/v1`,
		"unavailable",
		`${base}/v1 answered 503; the key itself was not checked.`,
	],
	[
		"slow answer",
		async () => {
			await sleep(300);
			return openaiList(["m"])();
		},
		"openai",
		`${base}/v1`,
		"timeout",
		`${base}/v1 did not answer in 0.05 s.`,
		50,
	],
	[
		"stalled body",
		(_, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.write('{"data":[');
			return undefined;
		},
		"openai",
		`${base}/v1`,
		"timeout",
		`${base}/v1 did not answer in 0.05 s.`,
		50,
	],
	[
		"closed local port",
		null,
		"openai",
		`${closedOrigin}/v1`,
		"refused",
		`Nothing answers at ${closedOrigin}/v1.`,
	],
	// Ollama's docs and some setups bind 0.0.0.0; a stopped server there is still local.
	[
		"closed port on 0.0.0.0",
		null,
		"openai",
		`http://0.0.0.0${port(closedOrigin)}/v1`,
		"refused",
		`Nothing answers at http://0.0.0.0${port(closedOrigin)}/v1.`,
	],
	[
		"unknown host",
		null,
		"anthropic",
		"http://equip-check.invalid",
		"unreachable",
		"Could not reach Anthropic.",
	],
	[
		"non-http URL",
		null,
		"openai",
		"localhost:11434/v1",
		"bad-url",
		"The base URL has no /v1/models route.",
	],
	[
		"key pasted as base URL",
		null,
		"openai",
		KEY,
		"bad-url",
		"The base URL has no /v1/models route.",
	],
];

// Each URL case runs plain, with the key as URL password, and with the key in the query.
const withKey = (url: string) =>
	URL.canParse(url) && url.startsWith("http")
		? [url, url.replace("://", `://u:${KEY}@`), `${url}?key=${KEY}`]
		: [url];

for (const [name, answer, provider, baseUrl, kind, message, timeoutMs] of cases)
	test(`${name} is ${kind}, and its message never holds the key`, async () => {
		if (answer) handle = answer;
		for (const url of withKey(baseUrl)) {
			const r = await listModels({
				provider,
				key: KEY,
				baseUrl: url,
				timeoutMs,
			});
			assert.deepStrictEqual(r, { ok: false, kind, message }, url);
			assert.ok(!r.ok && !r.message.includes(KEY));
		}
	});
