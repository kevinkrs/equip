// List prices in USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (fetched 2026-12-06). cache_write is the 5-minute write; cache_read is "cache hits and refreshes".
// Haiku 5.5 is priced by prompt length: a request whose prompt (input, cache reads and cache
// writes) is over 100,000 tokens pays the higher rates.
type Rate = {
	input: number;
	output: number;
	cache_read: number;
	cache_write: number;
};
const PRICES: Record<string, { rate: Rate; over100k?: Rate }> = {
	"claude-fable-5-2": {
		rate: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
	},
	"claude-opus-5-5": {
		rate: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
	},
	"claude-sonnet-5-5": {
		rate: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
	},
	"claude-haiku-5-5": {
		rate: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
		over100k: { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
	},
};
const PARTS = ["input", "output", "cache_read", "cache_write"] as const;
// Input is the uncached part only, as on the bill.
export type Tokens = Record<(typeof PARTS)[number], number>;

/** One request's list price in USD, or undefined for a model not in the table. */
export function priceRequest(model: string, t: Tokens) {
	const id = model.replace(/^anthropic:/, "");
	const key = Object.keys(PRICES).find(
		(k) => id === k || id.startsWith(`${k}-`),
	);
	if (!key) return undefined;
	const p = PRICES[key];
	const prompt = t.input + t.cache_read + t.cache_write;
	const rate = p.over100k && prompt > 100_000 ? p.over100k : p.rate;
	return PARTS.reduce((n, k) => n + t[k] * rate[k], 0) / 1e6;
}

type Attribute = {
	key: string;
	value?: { stringValue?: string; intValue?: string | number };
};
const attrs = (list: Attribute[] = []) =>
	Object.fromEntries(
		list.map((a) => [a.key, a.value?.stringValue ?? a.value?.intValue]),
	);
const n = (v: unknown) => {
	const x = Number(v ?? 0);
	return Number.isSafeInteger(x) && x >= 0 ? x : 0;
};

/**
 * Every priced request in the collector's files, keyed by the cell it belongs to:
 * `bench:<run>/<task>/<arm>/<rep>` from a Claude Code arm's resource, `equip:<run id>` from an
 * equip run's claude processes, and `svc:<service.name>` from Equip's own triage spans.
 */
function requests(files: Record<string, string>) {
	const out: {
		key: string;
		model: string;
		tokens: Tokens;
		classifier?: boolean;
	}[] = [];
	for (const text of Object.values(files))
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let batch: {
				resourceLogs?: {
					resource?: { attributes?: Attribute[] };
					scopeLogs?: {
						logRecords?: {
							body?: { stringValue?: string };
							attributes?: Attribute[];
						}[];
					}[];
				}[];
				resourceSpans?: {
					resource?: { attributes?: Attribute[] };
					scopeSpans?: {
						scope?: { name?: string };
						spans?: { attributes?: Attribute[] }[];
					}[];
				}[];
			};
			try {
				batch = JSON.parse(line);
			} catch {
				continue;
			}
			for (const rl of batch.resourceLogs ?? []) {
				const r = attrs(rl.resource?.attributes);
				const key = r["bench.run_id"]
					? `bench:${r["bench.run_id"]}/${r["bench.task"]}/${r["bench.arm"]}/${r["bench.rep"]}`
					: r["equip.run_id"]
						? `equip:${r["equip.run_id"]}`
						: undefined;
				if (!key) continue;
				for (const sl of rl.scopeLogs ?? [])
					for (const lr of sl.logRecords ?? []) {
						const a = attrs(lr.attributes);
						if (
							a["event.name"] !== "api_request" &&
							lr.body?.stringValue !== "claude_code.api_request"
						)
							continue;
						out.push({
							key,
							model: String(a.model ?? ""),
							// The auto_mode* query_source names: see NOT_IN_MODEL_USAGE in tokens.ts.
							classifier: /^auto_mode/.test(String(a.query_source)),
							tokens: {
								input: n(a.input_tokens),
								output: n(a.output_tokens),
								cache_read: n(a.cache_read_tokens),
								cache_write: n(a.cache_creation_tokens),
							},
						});
					}
			}
			for (const rs of batch.resourceSpans ?? []) {
				const service = attrs(rs.resource?.attributes)["service.name"];
				if (!service) continue;
				for (const ss of rs.scopeSpans ?? []) {
					// Only Equip's own chat spans: the Anthropic SDK traces the same call again.
					if (ss.scope?.name !== "equip") continue;
					for (const s of ss.spans ?? []) {
						const a = attrs(s.attributes);
						if (a["gen_ai.usage.input_tokens"] === undefined) continue;
						const read = n(a["gen_ai.usage.cache_read.input_tokens"]);
						const write = n(a["gen_ai.usage.cache_creation.input_tokens"]);
						out.push({
							key: `svc:${service}`,
							model: String(
								a["gen_ai.response.model"] ?? a["gen_ai.request.model"] ?? "",
							),
							tokens: {
								// LangChain's input_tokens is the total, cache reads and writes included.
								input: Math.max(
									0,
									n(a["gen_ai.usage.input_tokens"]) - read - write,
								),
								output: n(a["gen_ai.usage.output_tokens"]),
								cache_read: read,
								cache_write: write,
							},
						});
					}
				}
			}
		}
	return out;
}

/** Tokens and list-price cost of every request under the given cell keys. */
export function collectorUsage(files: Record<string, string>, keys: string[]) {
	const tokens: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
	let cost: number | undefined = 0;
	// The part Claude Code's own total_cost_usd covers, for the cross-check.
	let own: number | undefined = 0;
	const unpriced: string[] = [];
	let count = 0;
	for (const r of requests(files)) {
		if (!keys.includes(r.key)) continue;
		count++;
		for (const k of PARTS) tokens[k] += r.tokens[k];
		const p = priceRequest(r.model, r.tokens);
		if (p === undefined) {
			if (!unpriced.includes(r.model)) unpriced.push(r.model);
			cost = undefined;
			own = undefined;
		} else {
			if (cost !== undefined) cost += p;
			if (own !== undefined && !r.classifier) own += p;
		}
	}
	return {
		tokens,
		cost_usd: cost,
		cost_usd_no_classifier: own,
		unpriced,
		requests: count,
	};
}
