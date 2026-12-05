import { MODEL_ID, modelName } from "./model";

// The header values @anthropic-ai/sdk 1.17.0 sends, the SDK the triage runs on.
const ANTHROPIC_VERSION = "2026-10-21";

const PROVIDERS = {
	anthropic: {
		label: "Anthropic",
		base: "https://api.anthropic.com",
		path: "/v1/models?limit=1000",
	},
	openai: {
		label: "OpenAI",
		base: "https://api.openai.com/v1",
		path: "/models",
	},
};

export type CheckKind =
	| "bad-key" // 401
	| "no-access" // 403
	| "bad-url" // 404, another unexpected status, a non-JSON body or no model list in it
	| "refused" // nothing listens at the base URL
	| "unreachable" // timeout or DNS failure
	| "unavailable" // 429 or 5xx: the key was not checked
	| "unknown-model"; // the key works, but the list lacks the model

export type CheckResult =
	| { ok: true }
	| { ok: false; kind: CheckKind; message: string; suggestions?: string[] };

type ModelList = {
	data: { id: string }[];
	has_more?: boolean;
	last_id?: string;
};

// Checks a key and model against GET /v1/models, which costs no tokens. Messages never hold the key.
export async function checkModel(opts: {
	model: string;
	key: string;
	baseUrl?: string;
	timeoutMs?: number;
}): Promise<CheckResult> {
	const provider = opts.model.slice(0, opts.model.indexOf(":"));
	if (!MODEL_ID.test(opts.model) || !(provider in PROVIDERS))
		throw new Error(
			`checkModel: ${opts.model} is not anthropic:<id> or openai:<id>`,
		);
	const p = PROVIDERS[provider as keyof typeof PROVIDERS];
	const id = modelName(opts.model);
	const base = opts.baseUrl || p.base;
	// A custom OpenAI base URL is a local or other compatible server, not OpenAI; Anthropic's is a proxy.
	const who = provider === "openai" && opts.baseUrl ? base : p.label;
	const timeoutMs = opts.timeoutMs ?? 10_000;
	const fail = (kind: CheckKind, message: string): CheckResult => ({
		ok: false,
		kind,
		message,
	});
	const headers: Record<string, string> = {
		authorization: `Bearer ${opts.key}`,
	};
	if (provider === "anthropic")
		headers["anthropic-version"] = ANTHROPIC_VERSION;
	const signal = AbortSignal.timeout(timeoutMs);

	const ids: string[] = [];
	try {
		// Joined like both SDKs' buildURL: base + path, without a doubled slash.
		const first = new URL(
			base + (base.endsWith("/") ? p.path.slice(1) : p.path),
		);
		if (!first.protocol.startsWith("http"))
			return fail("bad-url", `${base} is not an http(s) URL.`);
		for (let url = first; ; ) {
			const res = await fetch(url, { headers, signal });
			if (res.status === 401)
				return fail("bad-key", `${who} rejected the key.`);
			if (res.status === 403)
				return fail("no-access", "The key works but cannot list models.");
			if (res.status === 404)
				return fail("bad-url", `${base} has no /v1/models route.`);
			if (res.status === 429 || res.status >= 500)
				return fail(
					"unavailable",
					`${who} answered ${res.status}; the key itself was not checked.`,
				);
			const body = (await res.json().catch(() => null)) as ModelList | null;
			if (
				!res.ok ||
				!Array.isArray(body?.data) ||
				!body.data.every((m) => typeof m?.id === "string")
			)
				return fail("bad-url", `${base} did not answer with a model list.`);
			ids.push(...body.data.map((m) => m.id));
			if (ids.includes(id)) return { ok: true };
			const next = body.last_id;
			if (
				!body.has_more ||
				typeof next !== "string" ||
				next === url.searchParams.get("after_id")
			)
				break;
			url = new URL(first);
			url.searchParams.set("after_id", next);
		}
	} catch (e) {
		const err = e as { name?: string; code?: string };
		if (err.code === "ECONNREFUSED")
			return fail("refused", `Nothing answers at ${base}.`);
		if (err.name === "TimeoutError")
			return fail(
				"unreachable",
				`Could not reach ${who} in ${timeoutMs / 1000} s.`,
			);
		if (err.code === "ERR_INVALID_URL")
			return fail("bad-url", `${base} is not a URL.`);
		// DNS failures (ENOTFOUND) and other connection errors.
		return fail("unreachable", `Could not reach ${who}.`);
	}
	const rank = (m: string) => (m.startsWith(id) ? 0 : 1000) + distance(id, m);
	return {
		ok: false,
		kind: "unknown-model",
		message: `${who} has no model "${id}".`,
		suggestions: ids.sort((a, b) => rank(a) - rank(b)).slice(0, 3),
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
