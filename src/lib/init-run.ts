import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	checkModel,
	type Failure,
	listModels,
	type ModelList,
	providerName,
	shown,
} from "./check";
import {
	CONFIG_FILE,
	readConfig,
	readTeamConfig,
	repoRoot,
	TeamConfig,
} from "./config";
import {
	type Answers,
	envTracked,
	isGitRepo,
	planFiles,
	Refusal,
	summary,
	type Tiers,
	upToDate,
	writeFiles,
} from "./init";
import { modelName } from "./model";
import { NAME } from "./name";
import { PROFILE_PATH, writeProfile } from "./profile";

type Choice = "anthropic" | "openai" | "openai-compatible";
const CHOICES: Choice[] = ["anthropic", "openai", "openai-compatible"];
const TIERS = ["light", "standard", "strong", "frontier"] as const;
const LABEL: Record<Choice, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	"openai-compatible": "OpenAI-compatible (local or proxy)",
};
const KEY_VAR: Record<Choice, string> = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	"openai-compatible": "OPENAI_API_KEY",
};
const CONSOLE: Partial<Record<Choice, string>> = {
	anthropic: "https://console.anthropic.com/settings/keys",
	openai: "https://platform.openai.com/api-keys",
};
// The Anthropic preset is the pinned built-in default of each tier.
const ANTHROPIC_TIERS: Tiers = readConfig({}).models;
// OpenAI retires model ids often, so each tier takes the first candidate the key's model list has.
const OPENAI_CANDIDATES: Tiers<string[]> = {
	frontier: ["gpt-6.2-astra", "gpt-6-sol"],
	strong: ["gpt-6.2-sol", "gpt-6-sol"],
	standard: ["gpt-5.4-mini", "gpt-6-luna"],
	light: ["gpt-6-luna", "gpt-5.4-mini"],
};
export const LOCAL_SERVERS: [string, string][] = [
	["Ollama", "http://localhost:11434/v1"],
	["LM Studio", "http://localhost:1234/v1"],
];
const USAGE = `Usage: ${NAME} init [--yes] [--provider <anthropic|openai|openai-compatible>]... [--base-url <url>] [--triage-model <id>] [--tier <light|standard|strong|frontier>=<id>]... [--tracing <off|otlp|file>] [--dir <path>] [--skip-checks] [--force] [--quiet]`;

class Exit extends Error {
	constructor(
		public code: number,
		message = "",
	) {
		super(message);
	}
}

export type InitIo = {
	input: NodeJS.ReadableStream;
	out: NodeJS.WritableStream;
	err: NodeJS.WritableStream;
	isTTY: boolean;
};

// Design's three lines per failure kind: what failed, the likely cause, the next step.
function failure(f: Failure & { suggestions?: string[] }, p: Choice) {
	const skip = `Try again, or save without checks: ${NAME} init --skip-checks.`;
	const lines: Record<Failure["kind"], string[]> = {
		"bad-key": [
			"The key is wrong, revoked or for another provider.",
			CONSOLE[p]
				? `Paste it again, or create one at ${CONSOLE[p]}.`
				: "Paste it again.",
		],
		"no-access": [
			"The key's workspace or project may lack model access.",
			`Check its permissions at ${CONSOLE[p] ?? "the server's settings"}.`,
		],
		"bad-url": [
			"The URL may be missing /v1 or point to the wrong server.",
			`For Ollama use ${LOCAL_SERVERS[0][1]}, for LM Studio ${LOCAL_SERVERS[1][1]}.`,
		],
		refused: [
			"The local server is not running.",
			"Start it (ollama serve, or LM Studio's server tab) and try again.",
		],
		unreachable: ["You may be offline or behind a proxy.", skip],
		timeout: ["The service or your connection is slow.", skip],
		unavailable: [
			"This is on their side or a rate limit.",
			`Try again in a minute, or save without checks: ${NAME} init --skip-checks.`,
		],
		"unknown-model": f.suggestions?.length
			? [
					`Close matches: ${f.suggestions.join(", ")}.`,
					"Type one of them, or another id.",
				]
			: ["Type another id."],
	};
	return [`failed  ${f.message}`, ...lines[f.kind]].join("\n");
}

export async function runInit(
	argv: string[],
	o: {
		cwd: string;
		env: Record<string, string | undefined>;
		io: InitIo;
		localServers?: [string, string][];
	},
): Promise<number> {
	const { io, env } = o;
	// Output is held until the env override notes are known, so they come first.
	let held: [NodeJS.WritableStream, string][] | undefined = [];
	const print = (to: NodeJS.WritableStream, l: string[]) => {
		for (const s of l) held ? held.push([to, `${s}\n`]) : to.write(`${s}\n`);
	};
	const release = () => {
		for (const [to, s] of held ?? []) to.write(s);
		held = undefined;
	};
	const say = (...l: string[]) => print(io.out, l);
	const warn = (...l: string[]) => print(io.err, l);
	// Ctrl+C: the writes are synchronous, so it lands before them or after them, never between temp files and renames.
	let wrote = false;
	const stop = () => {
		release();
		warn(
			wrote
				? "Stopped. The files above were written."
				: "Stopped. Nothing was written.",
		);
		process.exit(130);
	};
	process.once("SIGINT", stop);
	try {
		return await run();
	} catch (e) {
		release();
		if (e instanceof Refusal) e = new Exit(1, e.message);
		if (!(e instanceof Exit)) throw e;
		if (e.message) warn(e.message);
		return e.code;
	} finally {
		process.off("SIGINT", stop);
	}

	async function profile(root: string) {
		say("Building the repo profile (no model call)…");
		try {
			const p = await writeProfile(root);
			say(
				`ok  Wrote ${join(root, PROFILE_PATH)}: ${p.name}, ${p.files} files, ${p.areas.length} areas, ${p.tests.files} test files.`,
			);
		} catch (e) {
			throw new Exit(
				1,
				`failed  Wrote the files, but the profile build failed: ${(e as Error).message}.\nYour config is saved; only the profile is missing.\nRun ${NAME} profile to build it.`,
			);
		}
	}

	async function run() {
		let f: {
			yes?: boolean;
			provider?: string[];
			"base-url"?: string;
			"triage-model"?: string;
			tier?: string[];
			tracing?: string;
			dir?: string;
			"skip-checks"?: boolean;
			force?: boolean;
			quiet?: boolean;
		};
		// A key typed as a flag value is already in shell history; it is refused and never echoed.
		const keyLike = (v: string) =>
			/^sk[-_]/.test(v) || (v.length >= 40 && /^[\w.-]+$/.test(v));
		if (argv.some((a) => a.split("=").some(keyLike)))
			throw new Exit(
				2,
				"failed  That looks like an API key. Keys go in .env or your environment, never in flags.\nIf it was a real key, it is now in your shell history: rotate it.",
			);
		try {
			f = parseArgs({
				args: argv,
				options: {
					yes: { type: "boolean" },
					provider: { type: "string", multiple: true },
					"base-url": { type: "string" },
					"triage-model": { type: "string" },
					tier: { type: "string", multiple: true },
					tracing: { type: "string" },
					dir: { type: "string" },
					"skip-checks": { type: "boolean" },
					force: { type: "boolean" },
					quiet: { type: "boolean" },
				},
				strict: true,
			}).values;
		} catch (e) {
			// parseArgs quotes a stray argument, which is not echoed.
			const why =
				(e as { code?: string }).code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"
					? `${NAME} init takes only flags.`
					: (e as Error).message;
			throw new Exit(
				2,
				[
					why,
					/key/i.test(why) &&
						"Keys come only from the environment, so they never end up in shell history.",
					USAGE,
				]
					.filter(Boolean)
					.join("\n"),
			);
		}
		const bad = (what: string) => new Exit(2, `${what}\n${USAGE}`);
		for (const p of f.provider ?? [])
			if (!CHOICES.includes(p as Choice)) throw bad(`Unknown provider: ${p}`);
		if (f.tracing && !["off", "otlp", "file"].includes(f.tracing))
			throw bad(`Unknown tracing: ${f.tracing}`);
		for (const t of f.tier ?? [])
			if (!TIERS.some((n) => t.startsWith(`${n}=`) && t.length > n.length + 1))
				throw bad(`A tier reads <light|standard|strong|frontier>=<id>: ${t}`);

		// Where: the git root, unless --dir.
		const root = f.dir ? resolve(o.cwd, f.dir) : repoRoot(env, o.cwd);
		if (!isGitRepo(root))
			throw new Exit(
				2,
				`failed  ${NAME} init runs inside a git repository. Run git init first, or cd into your project.`,
			);
		if (!f.dir && root !== realpathSync(o.cwd))
			say(
				`Setting up ${NAME} in ${root} (git root). Use --dir to choose another folder.`,
			);
		if (envTracked(root))
			throw new Exit(
				1,
				`failed  .env is tracked by git, so a key written there would be committed.\nUntrack it with git rm --cached .env, then run ${NAME} init again.`,
			);
		const configPath = join(root, CONFIG_FILE);
		// A file that can't be read counts as absent with --force, which replaces it.
		let unreadable = false;
		try {
			readTeamConfig(root);
		} catch (e) {
			if (!f.force)
				throw new Exit(
					1,
					`failed  ${CONFIG_FILE} can't be read: ${(e as Error).message.slice(configPath.length + 2).replace(/\.$/, "")}.\nFix the file, or pass --force to replace it.`,
				);
			unreadable = true;
		}
		const old: TeamConfig =
			existsSync(configPath) && !unreadable
				? JSON.parse(readFileSync(configPath, "utf8"))
				: {};

		const skip = !!f["skip-checks"];
		if (skip)
			warn(
				`warning  Checks skipped: keys, endpoints and model ids are saved unverified. Run ${NAME} init again online to check them.`,
			);

		// Detect keys and local servers, to preselect.
		const envBase = env.OPENAI_BASE_URL || env.OPENAI_API_BASE || undefined;
		const found = (
			await Promise.all(
				(o.localServers ?? LOCAL_SERVERS).map(async ([name, url]) =>
					(
						await listModels({
							provider: "openai",
							key: "",
							baseUrl: url,
							timeoutMs: 500,
						})
					).ok
						? [name, url]
						: undefined,
				),
			)
		).filter((s) => !!s);
		// Env keys are found before servers, so an OpenAI key wins over a local server, unless a base URL says the key is for it.
		const detected: Choice[] = [];
		if (env.ANTHROPIC_API_KEY) detected.push("anthropic");
		if (envBase || f["base-url"]) detected.push("openai-compatible");
		else if (env.OPENAI_API_KEY) detected.push("openai");
		else if (found.length) detected.push("openai-compatible");
		const defaultProviders = (
			f["base-url"]
				? [...detected]
				: (old.providers ?? (detected.length ? detected : ["anthropic"]))
		) as Choice[];
		const defaultBase =
			f["base-url"] ?? envBase ?? found[0]?.[1] ?? LOCAL_SERVERS[0][1];
		if (
			f["base-url"] &&
			f.provider &&
			!f.provider.includes("openai-compatible")
		)
			throw bad(
				"--base-url is only read for openai-compatible: add --provider openai-compatible.",
			);

		// Tracing: whether the team traces is committed; the endpoint is personal.
		const traceFile = old.tracing?.file ?? `.${NAME}/traces.jsonl`;
		const tracing: Answers["tracing"] = !f.tracing
			? (old.tracing ?? { enabled: false })
			: f.tracing === "off"
				? { enabled: false }
				: f.tracing === "otlp"
					? { enabled: true, exporter: "otlp" }
					: { enabled: true, exporter: "file", file: traceFile };
		const flagTiers = Object.fromEntries(
			(f.tier ?? []).map((t) => [
				t.slice(0, t.indexOf("=")),
				t.slice(t.indexOf("=") + 1),
			]),
		) as Partial<Tiers>;

		if (!f.yes) {
			// The command a person can paste: the flags given, plus the defaults Enter would pick.
			const providers = [
				...new Set((f.provider as Choice[]) ?? defaultProviders),
			];
			const guess = (id: string) =>
				/^(anthropic|openai):/.test(id)
					? id
					: `${providers.includes("anthropic") && /^claude/.test(id) ? "anthropic" : "openai"}:${id}`;
			const triage = f["triage-model"]
				? guess(f["triage-model"])
				: (old.triageModel ??
					(providers.includes("anthropic")
						? ANTHROPIC_TIERS.frontier
						: providers.includes("openai")
							? `openai:${OPENAI_CANDIDATES.frontier[0]}`
							: undefined));
			const preset: Partial<Tiers> = providers.includes("anthropic")
				? ANTHROPIC_TIERS
				: providers.includes("openai")
					? Object.fromEntries(
							TIERS.map((t) => [t, `openai:${OPENAI_CANDIDATES[t][0]}`]),
						)
					: Object.fromEntries(TIERS.map((t) => [t, triage]));
			const tiers = { ...preset, ...old.tiers } as Tiers;
			for (const [t, id] of Object.entries(flagTiers))
				tiers[t as keyof Tiers] = guess(id as string);
			let differs = false;
			if (triage && existsSync(configPath))
				try {
					differs =
						planFiles(root, {
							providers,
							triageModel: triage,
							tiers,
							tracing,
							env: {},
						}).config.diff.length > 0;
				} catch {}
			throw new Exit(
				2,
				[
					io.isTTY
						? "Interactive setup isn't available yet. Pass the values as flags:"
						: `${NAME} init needs a terminal to ask questions. Pass the values as flags instead:`,
					[
						`  ${NAME} init --yes`,
						...providers.map((p) => `--provider ${p}`),
						providers.includes("openai-compatible") &&
							`--base-url ${shown(defaultBase) ?? "BASE_URL"}`,
						triage && `--triage-model ${triage}`,
						...(f.tier ?? []).map((t) => `--tier ${t}`),
						f.tracing && `--tracing ${f.tracing}`,
						f.dir && `--dir ${f.dir}`,
						skip && "--skip-checks",
						(f.force || differs) && "--force",
						f.quiet && "--quiet",
					]
						.filter(Boolean)
						.join(" "),
					!triage && "Add --triage-model with a model id your server lists.",
				]
					.filter(Boolean)
					.join("\n"),
			);
		}

		// A failed check stops the run.
		const fail = (message: string) => {
			warn(message);
			return new Exit(1, "Nothing was written.");
		};

		const providers = [
			...new Set((f.provider as Choice[] | undefined) ?? defaultProviders),
		];
		if (providers.includes("openai") && providers.includes("openai-compatible"))
			throw new Exit(
				2,
				"OpenAI and an OpenAI-compatible endpoint can't be used together: both go through OPENAI_BASE_URL.",
			);

		// Keys, each checked live.
		const set: Record<string, string> = {};
		let localKey = false;
		const lists: Partial<Record<"anthropic" | "openai", ModelList>> = {};
		const check = async (p: Choice, key: string, baseUrl?: string) => {
			const provider = p === "anthropic" ? "anthropic" : "openai";
			const slow = setTimeout(
				() => say(`Checking key with ${providerName(provider, baseUrl)}…`),
				300,
			);
			const r = await listModels({ provider, key, baseUrl });
			clearTimeout(slow);
			return r;
		};
		let compatBase: string | undefined;
		for (const p of providers) {
			const keyVar = KEY_VAR[p];
			if (p === "openai-compatible") {
				const base = defaultBase;
				const key = env.OPENAI_API_KEY || "";
				if (!skip) {
					const r = await check(p, key, base);
					if (!r.ok) throw fail(failure(r, p));
					lists.openai = r;
					say(
						`ok  ${key ? "Key works with" : "Connected to"} ${r.name} (${r.ids.length} models available).`,
					);
				}
				compatBase = base;
				if (base !== envBase) set.OPENAI_BASE_URL = base;
				localKey = !key;
			} else {
				const key = env[keyVar];
				if (!key)
					throw new Exit(
						2,
						`failed  ${keyVar} is not set. With --yes, keys come only from your environment.`,
					);
				if (!skip) {
					const r = await check(
						p,
						key,
						p === "anthropic" ? env.ANTHROPIC_BASE_URL : envBase,
					);
					if (!r.ok) throw fail(failure(r, p));
					lists[p] = r;
					say(
						`ok  Key works with ${r.name} (${r.ids.length} models available).`,
					);
				}
			}
		}

		// Model ids: provider:name, a bare name gets the provider whose list has it.
		const has = (k: "anthropic" | "openai", id: string) =>
			lists[k]?.ids.some((m) => m === id || m === `${id}:latest`);
		const qualify = (id: string) => {
			if (/^(anthropic|openai):/.test(id)) return id;
			if (has("anthropic", id)) return `anthropic:${id}`;
			if (has("openai", id)) return `openai:${id}`;
			const anthropic =
				providers.includes("anthropic") &&
				(providers.length === 1 || /^claude/.test(id));
			return `${anthropic ? "anthropic" : "openai"}:${id}`;
		};
		const checkId = (id: string) => {
			const p = id.startsWith("anthropic:") ? "anthropic" : "openai";
			if (!providers.some((c) => c.startsWith(p)))
				return `failed  ${id} is not served by ${providers.join(", ")}.\nType a model id of one of them.`;
			const list = lists[p];
			const r = list && checkModel(list, id);
			return r && !r.ok ? failure(r, p) : undefined;
		};
		const settle = (id: string) => {
			const bad = checkId(id);
			if (bad) throw fail(bad);
			return id;
		};
		// Each hosted provider's preset; an OpenAI tier none of whose candidates is listed stays empty.
		const presets: Partial<Record<Choice, Partial<Tiers>>> = {
			anthropic: ANTHROPIC_TIERS,
			openai: Object.fromEntries(
				TIERS.flatMap((t) => {
					const id = lists.openai
						? OPENAI_CANDIDATES[t].find((c) => has("openai", c))
						: OPENAI_CANDIDATES[t][0];
					return id ? [[t, `openai:${id}`]] : [];
				}),
			),
		};
		const tierOf = (id: string) =>
			Object.values(presets)
				.flatMap((t) => TIERS.filter((n) => t[n] === id))
				.at(0);

		// Triage model: the flag, else the current one, else the first preset's frontier, else a local server's first model.
		const hosted = providers.filter((p) => presets[p]);
		const local = lists.openai?.ids[0];
		const picked =
			(f["triage-model"] ? qualify(f["triage-model"]) : undefined) ??
			old.triageModel ??
			hosted.map((h) => presets[h]?.frontier).find(Boolean) ??
			(!hosted.length && local ? `openai:${local}` : undefined);
		if (!picked)
			throw new Exit(
				2,
				`failed  No triage model to default to. Pass one as a flag:\n  ${NAME} init ${[...argv, "--triage-model <id>"].join(" ")}`,
			);
		const triageModel = settle(picked);
		const triageTier = tierOf(triageModel);
		if (triageTier && triageTier !== "frontier")
			warn(
				`warning  ${modelName(triageModel)} is ${triageTier} tier. Triage quality may drop: risk and complexity can be under-rated, which gives a lighter setup than the ticket needs.`,
			);

		// Tier models: the current ones, else the first provider's preset, else the triage model.
		const preset = hosted[0];
		const base: Partial<Tiers> = {
			...(preset
				? presets[preset]
				: Object.fromEntries(TIERS.map((t) => [t, triageModel]))),
			...old.tiers,
		};
		const tiers: Partial<Tiers> = { ...base };
		for (const [t, id] of Object.entries(flagTiers))
			tiers[t as keyof Tiers] = qualify(id as string);
		const missing = TIERS.filter((t) => !tiers[t]);
		if (missing.length)
			throw new Exit(
				1,
				[
					...missing.map(
						(t) =>
							`failed  The OpenAI key lists no model for the ${t} tier (tried ${OPENAI_CANDIDATES[t].join(", ")}).\nPass one with --tier ${t}=<id>.`,
					),
					"Nothing was written.",
				].join("\n"),
			);
		for (const t of TIERS) settle(tiers[t] as string);
		const tiersLabel = TIERS.some((t) => tiers[t] !== base[t])
			? "custom"
			: old.tiers
				? "current"
				: preset
					? `${LABEL[preset]} preset`
					: "custom";

		// The same validation every later run does, on what would be written.
		const answers: Answers = {
			providers,
			triageModel,
			tiers: tiers as Tiers,
			tracing,
			env: set,
			localKey,
		};
		let notices: string[];
		try {
			notices = readConfig(
				{ ...env, ...set },
				TeamConfig.parse({ ...old, providers, triageModel, tiers, tracing }),
			).notices;
		} catch (e) {
			throw new Exit(1, `failed  ${CONFIG_FILE}: ${(e as Error).message}`);
		}
		const notes = notices.filter((n) => !(f.quiet && n.startsWith("note")));
		for (const n of notes) io.err.write(`${n}\n`);
		release();

		// Summary; an existing file that differs needs --force.
		const plan = planFiles(root, answers, unreadable);
		if (upToDate(plan)) {
			say(`${CONFIG_FILE} is already up to date.`);
			if (!existsSync(join(root, PROFILE_PATH))) await profile(root);
			return 0;
		}
		say(
			"",
			summary(plan, {
				baseUrl: compatBase,
				tiers: tiersLabel,
				unchecked: skip,
			}),
			"",
		);
		if (plan.config.exists && plan.config.diff.length > 0 && !f.force)
			throw new Exit(
				1,
				`failed  ${CONFIG_FILE} exists and differs. Pass --force to overwrite, or run ${NAME} init without --yes to review the diff.`,
			);

		// Write, then the profile.
		try {
			say(...writeFiles(plan));
			wrote = true;
		} catch (e) {
			throw new Exit(1, `failed  Could not write: ${(e as Error).message}`);
		}
		await profile(root);

		say(
			"",
			`Done. Commit ${CONFIG_FILE} so your team triages the same way.`,
			`Next: ${NAME} triage "<ticket link or text>"`,
			"Web view: bun run dev, then open http://localhost:3000",
		);
		return 0;
	}
}
