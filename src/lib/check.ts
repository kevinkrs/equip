import { modelName } from "./model";

// The header value @anthropic-ai/sdk 1.17.0 sends, the SDK the triage runs on.
const ANTHROPIC_VERSION = "2026-10-21";

const PROVIDERS = {
	anthropic: {
		label: "Anthropic",
		base: "https://api.anthropic.com",
		path: "/v1/models",
	},
	openai: {
		label: "OpenAI",
		base: "https://api.openai.com/v1",
		path: "/models",
	},
};
export type Provider = keyof typeof PROVIDERS;

export type CheckKind =
	| "bad-key" // 401
	| "no-access" // 403
	| "bad-url" // 404, another unexpected status, no model list in the body, or a base URL that isn't http(s)
	| "refused" // nothing listens at a local base URL
	| "unreachable" // DNS, TLS, or a refused connection to a hosted base URL
	| "timeout" // no full answer within timeoutMs
	| "unavailable" // 429 or 5xx: the key was not checked
	| "unknown-model"; // the key works, but the list lacks the model

export type Failure = { ok: false; kind: CheckKind; message: string };
export type ModelList = { ok: true; ids: string[]; name: string };
export type CheckResult = { ok: true } | (Failure & { suggestions?: string[] });

// The base URL as it may be shown: no username, password, query or hash. Undefined if it isn't http(s).
export function shown(baseUrl: string) {
	if (!URL.canParse(baseUrl)) return undefined;
	const u = new URL(baseUrl);
	if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
	return (u.origin + u.pathname).replace(/\/$/, "");
}

// How messages name the provider. A custom OpenAI base URL is another compatible server; Anthropic's is a proxy.
export function providerName(provider: Provider, baseUrl?: string) {
	const p = PROVIDERS[provider];
	if (!baseUrl || provider === "anthropic") return p.label;
	const url = shown(baseUrl);
	if (!url) return "The base URL";
	return url === p.base ? p.label : url;
}

export const isLocal = (url: URL) =>
	["localhost", "[::1]", "0.0.0.0", "[::]"].includes(url.hostname) ||
	/^127(\.\d+){3}$/.test(url.hostname);

// Lists every model a key can see, via GET /v1/models, which costs no tokens. Messages never hold the key.
export async function listModels(opts: {
	provider: Provider;
	key: string;
	baseUrl?: string;
	timeoutMs?: number;
}): Promise<ModelList | Failure> {
	const p = PROVIDERS[opts.provider];
	const base = opts.baseUrl || p.base;
	const url = shown(base);
	const name = providerName(opts.provider, opts.baseUrl);
	const timeoutMs = opts.timeoutMs ?? 10_000;
	const fail = (kind: CheckKind, message: string): Failure => ({
		ok: false,
		kind,
		message,
	});
	if (!url) return fail("bad-url", "The base URL has no /v1/models route.");

	// Joined like the SDKs' buildURL: the base path plus the route, keeping the base's query.
	const first = new URL(base);
	first.pathname = first.pathname.replace(/\/$/, "") + p.path;
	if (opts.provider === "anthropic") first.searchParams.set("limit", "1000");
	const headers: Record<string, string> = {
		authorization: `Bearer ${opts.key}`,
	};
	if (opts.provider === "anthropic")
		headers["anthropic-version"] = ANTHROPIC_VERSION;
	const signal = AbortSignal.timeout(timeoutMs);

	const ids: string[] = [];
	try {
		for (let next = first; ; ) {
			const res = await fetch(next, { headers, signal });
			if (res.status === 401)
				return fail("bad-key", `${name} rejected the key.`);
			if (res.status === 403)
				return fail("no-access", "The key works but cannot list models.");
			if (res.status === 429 || res.status >= 500)
				return fail(
					"unavailable",
					`${name} answered ${res.status}; the key itself was not checked.`,
				);
			const body = (await res.json().catch((e) => {
				if (signal.aborted) throw e;
				return null;
			})) as {
				data?: { id?: unknown }[];
				has_more?: boolean;
				last_id?: unknown;
			} | null;
			if (
				!res.ok ||
				!Array.isArray(body?.data) ||
				!body.data.every((m) => typeof m?.id === "string")
			)
				return fail("bad-url", `${url} has no /v1/models route.`);
			ids.push(...body.data.map((m) => m.id as string));
			const after = body.last_id;
			if (
				!body.has_more ||
				typeof after !== "string" ||
				after === next.searchParams.get("after_id")
			)
				return { ok: true, ids, name };
			next = new URL(first);
			next.searchParams.set("after_id", after);
		}
	} catch (e) {
		if (signal.aborted)
			return fail(
				"timeout",
				`${name} did not answer in ${timeoutMs / 1000} s.`,
			);
		if ((e as { code?: string }).code === "ECONNREFUSED" && isLocal(first))
			return fail("refused", `Nothing answers at ${url}.`);
		return fail("unreachable", `Could not reach ${name}.`);
	}
}

// Whether a listed model serves `model` (provider:name); if not, up to 3 close ids, prefix matches first.
export function checkModel(list: ModelList, model: string): CheckResult {
	const id = modelName(model);
	// Ollama lists its default tag as id:latest and serves it as id.
	if (list.ids.includes(id) || list.ids.includes(`${id}:latest`))
		return { ok: true };
	// Close means a prefix match, or within max(2, a third of the id's length) edits.
	const close = list.ids
		.map((m) => [distance(id, m) - (m.startsWith(id) ? 1000 : 0), m] as const)
		.filter(([d]) => d <= Math.max(2, id.length / 3));
	return {
		ok: false,
		kind: "unknown-model",
		message: `${list.name} has no model "${id}".`,
		suggestions: close
			.sort(([a], [b]) => a - b)
			.slice(0, 3)
			.map(([, m]) => m),
	};
}

// Levenshtein distance, one row at a time.
function distance(a: string, b: string) {
	let row = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++)
			next[j] = Math.min(
				row[j] + 1,
				next[j - 1] + 1,
				row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		row = next;
	}
	return row[b.length];
}
