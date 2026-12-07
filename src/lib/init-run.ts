import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs, parseEnv } from "node:util";
import { type AsanaError, asanaUser, CHECK_TOKEN } from "./asana";
import {
	checkModel,
	type Failure,
	isLocal,
	listModels,
	type ModelList,
	providerName,
	shown,
} from "./check";
import {
	CONFIG_FILE,
	openaiBase,
	readConfig,
	readTeamConfig,
	repoRoot,
	TeamConfig,
} from "./config";
import {
	type Answers,
	ENV_FILE,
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
const SAMPLE =
	"Add a --version flag to the command line tool that prints the version from package.json and exits.";
const USAGE = `Usage: ${NAME} init [--yes] [--provider <anthropic|openai|openai-compatible>]... [--base-url <url>] [--triage-model <id>] [--tier <light|standard|strong|frontier>=<id>]... [--tracing <off|otlp|file>] [--dir <path>] [--skip-checks] [--force] [--quiet]`;

class Exit extends Error {
	constructor(
		public code: number,
		message = "",
	) {
		super(message);
	}
}

class Stop extends Error {}

export type InitIo = {
	input: NodeJS.ReadableStream;
	out: NodeJS.WritableStream;
	err: NodeJS.WritableStream;
	isTTY: boolean;
};

export type SampleTriage = (
	root: string,
	model: string,
	env: Record<string, string>,
) => Promise<{
	triage: { inputTokens: number; outputTokens: number; seconds: number };
}>;

// Runs the real triage once; the keys typed in this run are not in the environment yet.
const sampleTriage: SampleTriage = async (root, model, env) => {
	Object.assign(process.env, env);
	// The settings module prints its notices when it loads; init has printed them already.
	const error = console.error;
	console.error = () => {};
	const { triage } = await import("./agent").finally(() => {
		console.error = error;
	});
	const { flushTracing } = await import("./tracing");
	try {
		return await triage(SAMPLE, root, model);
	} finally {
		await flushTracing();
	}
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
	// A model id may be a key typed in the wrong place, so it is not repeated.
	const message =
		f.kind === "unknown-model"
			? f.message.replace(/ "[^"]*"\.$/, " by that id.")
			: f.message;
	return [`failed  ${message}`, ...lines[f.kind]].join("\n");
}

// Typed input only: each answer is one line. A closed input, or Ctrl+C at a question, stops the run.
// Ctrl+C while no question waits (a check, the profile) calls onStop, since a terminal in raw mode sends no signal.
function prompter(io: InitIo, onStop: () => void) {
	const terminal =
		(io.input as { isTTY?: boolean }).isTTY === true &&
		(io.out as { isTTY?: boolean }).isTTY === true;
	// readline echoes typed characters to its output; only a visible question unmutes it, so a key pasted ahead isn't shown.
	let muted = true;
	let pending = false;
	const echo = new Writable({
		write(chunk, _enc, done) {
			if (!muted) io.out.write(chunk);
			done();
		},
	});
	Object.defineProperty(echo, "columns", {
		get: () => (io.out as { columns?: number }).columns,
	});
	// No history, so the Up arrow can't bring back a hidden key.
	const rl = createInterface({
		input: io.input,
		output: echo,
		terminal,
		historySize: 0,
	});
	rl.on("SIGINT", () => (pending ? rl.close() : onStop()));
	const lines = rl[Symbol.asyncIterator]();
	const ask = async (q: string, hidden = false) => {
		io.out.write(`${q} `);
		rl.setPrompt(`${q} `);
		muted = hidden;
		pending = true;
		const line = await lines.next();
		pending = false;
		muted = true;
		if (line.done) throw new Stop();
		// A terminal shows the typed line; piped input is echoed, so a transcript reads the same.
		if (!terminal || hidden) io.out.write(hidden ? "\n" : `${line.value}\n`);
		return line.value.trim();
	};
	return { ask, close: () => rl.close() };
}

export async function runInit(
	argv: string[],
	o: {
		cwd: string;
		env: Record<string, string | undefined>;
		io: InitIo;
		localServers?: [string, string][];
		envFile?: string;
		sampleTriage?: SampleTriage;
		asanaFetch?: typeof fetch;
	},
): Promise<number> {
	const { io } = o;
	const envName = o.envFile ?? ENV_FILE;
	let env = o.env;
	const say = (...l: string[]) => {
		for (const s of l) io.out.write(`${s}\n`);
	};
	const warn = (...l: string[]) => {
		for (const s of l) io.err.write(`${s}\n`);
	};
	// Ctrl+C: the writes are synchronous, so it lands before them or after them, never between temp files and renames.
	let wrote = false;
	let profiled = false;
	const stopped = () =>
		!wrote
			? "Stopped. Nothing was written."
			: profiled
				? "Stopped. The files above were written."
				: `Stopped. The files above were written.\nRun ${NAME} profile to build the profile.`;
	const stop = () => {
		warn(stopped());
		process.exit(130);
	};
	process.once("SIGINT", stop);
	let prompt: ReturnType<typeof prompter> | undefined;
	// Counts questions, so a retry loop can tell whether a pass asked anything.
	let asked = 0;
	const ask = (q: string, hidden = false) => {
		asked++;
		prompt ??= prompter(io, stop);
		return prompt.ask(q, hidden);
	};
	try {
		return await run();
	} catch (e) {
		if (e instanceof Stop) {
			say("");
			warn(stopped());
			return 130;
		}
		const x = e instanceof Refusal ? new Exit(1, e.message) : e;
		if (!(x instanceof Exit)) throw x;
		if (x.message) warn(x.message);
		return x.code;
	} finally {
		process.off("SIGINT", stop);
		prompt?.close();
	}

	async function profile(root: string) {
		say("Building the repo profile (no model call)…");
		try {
			const p = await writeProfile(root);
			profiled = true;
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
			/^(sk-|sk_|hf_|AIza|gsk_|xai-|pplx-)/.test(v) ||
			/^[0-9a-f]{32,}$/i.test(v) ||
			(v.length >= 32 &&
				/^[\w-]+$/.test(v) &&
				/[A-Z]/.test(v) &&
				/[a-z]/.test(v) &&
				/\d/.test(v));
		if (argv.some((a) => a.split("=").some(keyLike)))
			throw new Exit(
				2,
				`failed  That looks like an API key. Keys go in ${envName} or your environment, never in flags.\nIf it was a real key, it is now in your shell history: rotate it.`,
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
			if (!CHOICES.includes(p as Choice))
				throw bad("--provider takes anthropic, openai or openai-compatible.");
		if (f.tracing && !["off", "otlp", "file"].includes(f.tracing))
			throw bad("--tracing takes off, otlp or file.");
		for (const t of f.tier ?? [])
			if (!TIERS.some((n) => t.startsWith(`${n}=`) && t.length > n.length + 1))
				throw bad(
					"--tier takes <tier>=<model-id>, where <tier> is light, standard, strong or frontier.",
				);

		// Where: the git root, unless --dir.
		const root = f.dir ? resolve(o.cwd, f.dir) : repoRoot(env, o.cwd);
		if (!isGitRepo(root))
			throw new Exit(
				2,
				`failed  ${NAME} init runs inside a git repository. Run git init first, or cd into your project.`,
			);
		if (envTracked(root, envName))
			throw new Exit(
				1,
				`failed  ${envName} is tracked by git, so a key written there would be committed.\nUntrack it with git rm --cached ${envName}, then run ${NAME} init again.`,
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
		// The root's .env, which a run from a subfolder doesn't load, counts as the environment.
		const envPath = join(root, envName);
		const fileEnv = existsSync(envPath)
			? parseEnv(readFileSync(envPath, "utf8"))
			: {};
		// The shell's own values: Bun loads the cwd's .env into the environment too, so a value equal to the file's is the file's.
		const shell = Object.fromEntries(
			Object.entries(env).filter(([k, v]) => v && v !== fileEnv[k]),
		) as Record<string, string>;
		env = { ...fileEnv, ...shell };

		// Notes on the environment alone come before any other output; those about the config wait for the new one.
		let early: string[] = [];
		try {
			early = readConfig(env).notices;
		} catch {}
		for (const n of early) if (!(f.quiet && n.startsWith("note"))) warn(n);
		if (!f.dir && root !== realpathSync(o.cwd))
			say(
				`Setting up ${NAME} in ${root} (git root). Use --dir to choose another folder.`,
			);

		const interactive = !f.yes && io.isTTY;
		const skip = !!f["skip-checks"];
		if (skip)
			warn(
				`warning  Checks skipped: keys, endpoints and model ids are saved unverified. Run ${NAME} init again online to check them.`,
			);

		// Detect keys and local servers, to preselect.
		const envBase = openaiBase(env);
		// A server is probed only when it could change the default: the providers or the base URL.
		const probe =
			!skip &&
			!f["base-url"] &&
			!envBase &&
			// Asked interactively, the providers can be any of them.
			(
				f.provider ?? (interactive ? CHOICES : (old.providers ?? CHOICES))
			).includes("openai-compatible");
		const found = (
			await Promise.all(
				(probe ? (o.localServers ?? LOCAL_SERVERS) : []).map(
					async ([name, url]) =>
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
		let tracing: Answers["tracing"] = !f.tracing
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

		let providers = [
			...new Set((f.provider as Choice[] | undefined) ?? defaultProviders),
		];
		if (providers.includes("openai") && providers.includes("openai-compatible"))
			throw new Exit(
				2,
				"OpenAI and an OpenAI-compatible endpoint can't be used together: both go through OPENAI_BASE_URL.",
			);

		// Model ids: provider:name, a bare name gets the provider whose list has it.
		const lists: Partial<Record<"anthropic" | "openai", ModelList>> = {};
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

		// The command a person can paste: the flags given, plus the defaults Enter would pick.
		const command = (triage: string | undefined, force: boolean) =>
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
				force && "--force",
				f.quiet && "--quiet",
			]
				.filter(Boolean)
				.join(" ");
		const noTriage = "Add --triage-model with a model id your server lists.";

		if (!f.yes && !io.isTTY) {
			const triage = f["triage-model"]
				? qualify(f["triage-model"])
				: (old.triageModel ??
					(providers.includes("anthropic")
						? ANTHROPIC_TIERS.standard
						: providers.includes("openai")
							? `openai:${OPENAI_CANDIDATES.standard[0]}`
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
				tiers[t as keyof Tiers] = qualify(id as string);
			let differs = false;
			if (triage && existsSync(configPath))
				try {
					differs =
						planFiles(
							root,
							{
								providers,
								triageModel: triage,
								tiers,
								tracing,
								env: {},
							},
							false,
							envName,
						).config.diff.length > 0;
				} catch {}
			throw new Exit(
				2,
				[
					`${NAME} init needs a terminal to ask questions. Pass the values as flags instead:`,
					command(triage, !!f.force || differs),
					!triage && noTriage,
				]
					.filter(Boolean)
					.join("\n"),
			);
		}

		// One answer from a fixed set: Enter takes the default, anything else asks again.
		const choose = async (q: string, valid: string[], def: string) => {
			for (;;) {
				const a = (await ask(q)).toLowerCase() || def;
				const hit = valid.find(
					(v) => a === v || (/^[a-z]/.test(v) && a.startsWith(v)),
				);
				if (hit) return hit;
				say(`Type ${valid.slice(0, -1).join(", ")} or ${valid.at(-1)}.`);
			}
		};
		const yn = async (q: string, def: boolean) => {
			for (;;) {
				const a = (await ask(q)).toLowerCase();
				if (!a) return def;
				if (/^y(es)?$/.test(a)) return true;
				if (/^no?$/.test(a)) return false;
				say("Type y or n.");
			}
		};
		// A failed check stops a --yes run; interactive, the question comes again.
		const fail = (message: string) => {
			warn(message);
			return new Exit(1, "Nothing was written.");
		};
		const failures = () => {
			let n = 0;
			return (message: string) => {
				if (!interactive) throw fail(message);
				warn(message);
				if (++n === 3) say("Ctrl+C quits without writing anything.");
			};
		};

		const foundLines = [
			...["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
				.filter((k) => env[k])
				.map((k) => `  ${k.padEnd(20)}in your environment`),
			...found.map(
				([name, url]) => `  ${name.padEnd(20)}at ${url.replace(/\/v1$/, "")}`,
			),
		];
		if (interactive && foundLines.length) say("Found", ...foundLines, "");

		// Providers.
		const conflict =
			"OpenAI and an OpenAI-compatible endpoint can't be used together: both go through OPENAI_BASE_URL.";
		if (interactive && !f.provider) {
			say("Providers (comma-separated, e.g. 1,3)");
			for (const [i, c] of CHOICES.entries()) {
				const note = [
					c === "openai-compatible"
						? found.map(([n]) => `${n} found`).join(", ")
						: env[KEY_VAR[c]] && "key found",
					c === "openai" && "(2 or 3, not both)",
				]
					.filter(Boolean)
					.join(" ");
				say(`  ${i + 1}  ${LABEL[c].padEnd(36)}${note || ""}`.trimEnd());
			}
			const def = defaultProviders.map((p) => CHOICES.indexOf(p) + 1).join(",");
			for (;;) {
				const a = (await ask(`Choose [${def}]:`)) || def;
				const picked = a
					.split(/[\s,]+/)
					.filter(Boolean)
					.map((x) => CHOICES[Number(x) - 1] ?? CHOICES.find((c) => c === x));
				if (!picked.length || picked.some((p) => !p))
					say("Type numbers from 1 to 3, separated by commas.");
				else if (
					picked.includes("openai") &&
					picked.includes("openai-compatible")
				)
					say(conflict, "Pick 2 or 3, with or without 1.");
				else {
					providers = [...new Set(picked as Choice[])];
					break;
				}
			}
			say("");
		}

		// Keys, each checked live. A local server may need no key.
		const set: Record<string, string> = {};
		let localKey = false;
		let compatBase: string | undefined;
		for (const p of providers) {
			const failed = failures();
			const local = p === "openai-compatible";
			const provider = p === "anthropic" ? "anthropic" : "openai";
			const keyVar = KEY_VAR[p];
			// The env key is offered again after a failure that wasn't about the key.
			let reuse = true;
			let rejected = false;
			for (;;) {
				const askedBefore = asked;
				const baseUrl =
					p === "anthropic"
						? env.ANTHROPIC_BASE_URL
						: !local
							? envBase
							: interactive && (!reuse || !f["base-url"])
								? (await ask(`Base URL [${defaultBase}]:`)) || defaultBase
								: defaultBase;
				const envKey = env[keyVar] || "";
				let key = envKey;
				let typed = false;
				if (interactive) {
					// The env key goes without asking only to a server on this machine.
					const onThisMachine =
						local &&
						!!baseUrl &&
						URL.canParse(baseUrl) &&
						isLocal(new URL(baseUrl));
					// After the key was rejected, a key is asked for, so a local server that refuses it can't loop.
					const useEnv =
						!!envKey &&
						reuse &&
						(onThisMachine ||
							(await yn(`Use ${keyVar} from your environment? [Y/n]`, true)));
					if (!useEnv) {
						key = await ask(
							local
								? "API key, if the server needs one (Enter to skip):"
								: `${LABEL[p]} API key (input hidden):`,
							true,
						);
						typed = !!key;
						if (!key && !local) continue;
					}
				}
				if (!key && !local)
					throw new Exit(
						2,
						`failed  ${keyVar} is not set. With --yes, keys come only from your environment.`,
					);
				const apiBase = env.OPENAI_API_BASE?.trim();
				if (local && apiBase && apiBase !== baseUrl) {
					failed(
						`failed  OPENAI_API_BASE is set to ${shown(apiBase) ?? "a URL"} and wins over OPENAI_BASE_URL.\nUnset it, or pass --base-url with that value.`,
					);
					reuse = false;
					continue;
				}
				if (!skip) {
					const slow = setTimeout(
						() => say(`Checking key with ${providerName(provider, baseUrl)}…`),
						300,
					);
					const r = await listModels({ provider, key, baseUrl });
					clearTimeout(slow);
					if (!r.ok) {
						failed(failure(r, p));
						if (
							key === envKey &&
							(r.kind === "bad-key" || r.kind === "no-access")
						)
							rejected = true;
						// A pass that asked nothing would fail the same way again, so the next one asks.
						reuse =
							r.kind !== "bad-key" &&
							r.kind !== "no-access" &&
							asked > askedBefore;
						continue;
					}
					lists[provider] = r;
					say(
						`ok  ${key ? `Key ${typed && key.length > 8 ? `…${key.slice(-4)} ` : ""}works with` : "Connected to"} ${r.name} (${r.ids.length} models available).`,
					);
				}
				if (typed) set[keyVar] = key;
				// A rejected env key the user skipped is replaced, so later runs don't send it again.
				else if (local && !key && rejected) set[keyVar] = "local";
				if ((typed || (local && !key)) && shell[keyVar])
					warn(
						`warning  ${keyVar} in your shell overrides ${envName}. Unset it, or the old key keeps being used.`,
					);
				if (local) {
					if (shell.OPENAI_BASE_URL && shell.OPENAI_BASE_URL !== baseUrl)
						warn(
							`warning  OPENAI_BASE_URL in your shell overrides ${envName}. Unset it, or the old URL keeps being used.`,
						);
					compatBase = baseUrl;
					if (baseUrl !== envBase) set.OPENAI_BASE_URL = baseUrl as string;
					localKey = !key;
				}
				break;
			}
		}

		// A model id must be in its provider's list; a provider outside the list is refused later by readConfig.
		// Interactive, a failing id is asked again until it passes.
		const check = (id: string) => {
			const p = id.startsWith("anthropic:") ? "anthropic" : "openai";
			return { p, r: lists[p] && checkModel(lists[p], id) } as const;
		};
		const settle = async (id: string, again: () => Promise<string>) => {
			const failed = failures();
			for (;;) {
				const { p, r } = check(id);
				if (!r || r.ok) return id;
				failed(failure(r, p));
				id = await again();
			}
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
		// The highest tier the id fills: a model that is both light and standard counts as standard.
		const tierOf = (id: string) =>
			Object.values(presets)
				.flatMap((t) => TIERS.filter((n) => t[n] === id))
				.at(-1);

		// Triage model: the flag, else the current one, else the first preset's standard model, else a local server's first model.
		const hosted = providers.filter((p) => presets[p]);
		const local = lists.openai?.ids[0];
		const picked =
			(f["triage-model"] ? qualify(f["triage-model"]) : undefined) ??
			old.triageModel ??
			hosted.map((h) => presets[h]?.standard).find(Boolean) ??
			(!hosted.length && local ? `openai:${local}` : undefined);
		if (!picked && !interactive)
			throw new Exit(
				2,
				[
					"failed  No triage model to default to. Pass the values as flags:",
					command(undefined, !!f.force),
					noTriage,
				].join("\n"),
			);
		// The choices: each hosted preset's frontier, strong and standard model, else a local server's first models.
		const options = hosted.length
			? [
					...new Map(
						hosted.flatMap((h) =>
							(["frontier", "strong", "standard"] as const).flatMap((t) => {
								const id = presets[h]?.[t];
								const label = t === "standard" ? "standard (recommended)" : t;
								return id ? [[id, { id, label }] as const] : [];
							}),
						),
					).values(),
				]
			: (lists.openai?.ids ?? [])
					.slice(0, 5)
					.map((m) => ({ id: `openai:${m}`, label: "local" }));
		const listed = [
			...(lists.anthropic?.ids ?? []).map((m) => `anthropic:${m}`),
			...(lists.openai?.ids ?? []).map((m) => `openai:${m}`),
		];
		const showOptions = () => {
			say("", "Triage model");
			for (const [i, x] of options.entries())
				say(`  ${i + 1}  ${modelName(x.id).padEnd(20)}${x.label}`);
			say(
				`  ${options.length + 1}  ${hosted.length ? "another model id" : "a model id"}`,
			);
		};
		// A number, or a model id typed in full or by a unique prefix. After a failed id, its default is the standard option if it passes, else the first option that passes.
		let def = picked;
		const chooseModel = async () => {
			const n = options.length + 1;
			const i = options.findIndex((x) => x.id === def);
			for (;;) {
				const a = await ask(
					`Choose 1-${n}${i >= 0 ? ` [${i + 1}]` : def ? ` [${modelName(def)}]` : ""}:`,
				);
				if (!a) {
					if (def) return def;
				} else if (/^\d+$/.test(a)) {
					const k = Number(a);
					if (k >= 1 && k < n) return options[k - 1].id;
					if (k === n)
						for (;;) {
							const id = await ask("Model id:");
							if (id) return qualify(id);
						}
				} else if (!/\s/.test(a)) {
					const all = [...new Set([...options.map((x) => x.id), ...listed])];
					const exact = all.find((x) => x === a || modelName(x) === a);
					const prefix = all.filter(
						(x) => x.startsWith(a) || modelName(x).startsWith(a),
					);
					if (exact) return exact;
					if (prefix.length === 1) return prefix[0];
					if (!prefix.length) return qualify(a);
				}
				say(`Type a number from 1 to ${n}, or a model id.`);
			}
		};
		let first = picked;
		let listedOnce = false;
		if (interactive && !f["triage-model"]) {
			showOptions();
			listedOnce = true;
			first = await chooseModel();
		}
		const triageModel = await settle(first as string, async () => {
			const ok = options.filter((x) => check(x.id).r?.ok !== false);
			def = (ok.find((x) => x.label.startsWith("standard")) ?? ok[0])?.id;
			if (!listedOnce) showOptions();
			listedOnce = true;
			return chooseModel();
		});
		const triageTier = tierOf(triageModel);
		if (triageTier === "light")
			warn(
				`warning  ${modelName(triageModel)} is ${triageTier} tier. Triage quality may drop: risk and complexity can be under-rated, which gives a lighter setup than the ticket needs.`,
			);
		// With openai-compatible chosen, OpenAI ids go to the local server, since openai can't be chosen with it.
		if (
			interactive &&
			!triageTier &&
			providers.includes("openai-compatible") &&
			triageModel.startsWith("openai:")
		)
			warn(
				`warning  ${modelName(triageModel)} is a local model with no tier. Triage quality depends on it: risk and complexity can be under-rated.`,
			);

		// Tier models: the current ones, else one provider's preset, else the triage model.
		let preset = hosted[0];
		if (interactive && !old.tiers && hosted.length > 1 && !f.tier) {
			const pick = await choose(
				`Preset from: ${hosted.map((h, i) => `${i + 1} ${LABEL[h]}`).join("  ")} [1]:`,
				hosted.map((_, i) => `${i + 1}`),
				"1",
			);
			preset = hosted[Number(pick) - 1];
		}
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
		if (missing.length && !interactive)
			throw fail(
				missing
					.map(
						(t) =>
							`failed  No ${t} model available to this key. Pass --tier ${t}=<id>.`,
					)
					.join("\n"),
			);
		const askTier = async (t: keyof Tiers) => {
			for (;;) {
				const id =
					(await ask(tiers[t] ? `${t} [${modelName(tiers[t])}]:` : `${t}:`)) ||
					tiers[t];
				if (id) return qualify(id);
			}
		};
		const presetLabel = old.tiers
			? "current"
			: preset
				? `${LABEL[preset]} preset`
				: "custom";
		let customize = false;
		if (interactive && !f.tier) {
			say("", `Tier models for agents (${presetLabel})`);
			for (const t of TIERS)
				say(
					`  ${t.padEnd(11)}${tiers[t] ? modelName(tiers[t]) : "(none available to this key)"}`,
				);
		}
		// A tier no candidate covers is asked first, with no default.
		if (interactive) for (const t of missing) tiers[t] = await askTier(t);
		if (interactive && !f.tier)
			customize =
				(!preset && !old.tiers) ||
				(await choose(
					"Use this preset? [Y/n/c to customize]:",
					["y", "n", "c"],
					"y",
				)) !== "y";
		for (const t of TIERS)
			tiers[t] = await settle(
				customize ? await askTier(t) : (tiers[t] as string),
				() => askTier(t),
			);
		const tiersLabel = TIERS.some((t) => tiers[t] !== base[t])
			? "custom"
			: presetLabel;

		if (interactive && !f.tracing) {
			say("");
			const was = old.tracing?.enabled ?? false;
			const on = await yn(
				`Send traces to an OTLP backend (Langfuse, LangSmith, Phoenix)? [${was ? "Y/n" : "y/N"}]`,
				was,
			);
			if (!on) tracing = { enabled: false };
			else {
				const def = old.tracing?.exporter === "file" ? "2" : "1";
				const a = await choose(
					`Exporter: 1 OTLP endpoint  2 JSON-lines file [${def}]:`,
					["1", "2"],
					def,
				);
				if (a === "2")
					tracing = { enabled: true, exporter: "file", file: traceFile };
				else {
					tracing = { enabled: true, exporter: "otlp" };
					const endpointSet = !!(
						env.OTEL_EXPORTER_OTLP_ENDPOINT ||
						env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
					);
					const e = endpointSet
						? ""
						: await ask(
								`OTLP endpoint (personal, saved to ${envName}) [none]:`,
							);
					if (e) set.OTEL_EXPORTER_OTLP_ENDPOINT = e;
				}
			}
		}

		// Ticket sources are checked, never set up: Orca reads Asana links with ASANA_TOKEN from the environment.
		if (interactive) {
			const token = env.ASANA_TOKEN;
			const lines: string[] = [];
			if (!token) {
				if (!f.quiet)
					lines.push(
						`note  Asana links need ASANA_TOKEN in ${envName}: create a personal access token in Asana under Settings, Apps, Developer apps. Without it, paste the ticket text.`,
					);
			} else if (!skip)
				await asanaUser(token, o.asanaFetch).then(
					(name) => lines.push(`ok  Asana token works (${name}).`),
					(e: AsanaError) => {
						// The shell's value wins over the file's, so the fix goes where the token came from.
						const fix =
							e.fix === CHECK_TOKEN
								? `${CHECK_TOKEN} in ${shell.ASANA_TOKEN ? "your shell environment" : envName}`
								: e.fix;
						warn(
							`warning  ${e.what}${fix ? `: ${fix}` : ""}. Until then, paste the ticket text.`,
						);
					},
				);
			if (!f.quiet)
				lines.push(
					"note  GitHub issue links aren't supported yet: paste the ticket text.",
				);
			if (lines.length) say("", ...lines);
		}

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
		for (const n of notices)
			if (!early.includes(n) && !(f.quiet && n.startsWith("note"))) warn(n);

		// Summary; an existing file that differs needs --force.
		const plan = planFiles(root, answers, unreadable, envName);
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
		const changed =
			plan.config.exists &&
			!plan.config.replaced &&
			plan.config.diff.length > 0;
		if (changed && !f.force && !interactive)
			throw new Exit(
				1,
				`failed  ${CONFIG_FILE} exists and differs. Pass --force to overwrite, or run ${NAME} init without --yes to review the diff.`,
			);
		if (
			interactive &&
			!(changed
				? await yn(
						`Update ${CONFIG_FILE}${plan.env ? ` and ${envName}` : ""}? [y/N]`,
						false,
					)
				: await yn("Write these files? [Y/n]:", true))
		) {
			say("Nothing was written.");
			return 0;
		}

		// Write, then the profile.
		try {
			say(...writeFiles(plan));
			wrote = true;
		} catch (e) {
			throw new Exit(1, `failed  Could not write: ${(e as Error).message}`);
		}
		await profile(root);

		// The optional sample triage, the only step that calls a model. readline closes first, so Ctrl+C reaches the signal handler.
		if (interactive) {
			say("");
			const run = await yn(
				`Run a sample triage now? It calls ${modelName(answers.triageModel)} once. [y/N]`,
				false,
			);
			prompt?.close();
			if (run)
				try {
					const { triage } = await (o.sampleTriage ?? sampleTriage)(
						root,
						answers.triageModel,
						// The triage loads neither the root's env file nor --dir's config by itself.
						// The user's choices in this run win over the shell, which wins over the file.
						{
							...fileEnv,
							...Object.fromEntries(
								Object.entries(shell).filter(
									([k]) => !(k in set) && !(localKey && k === "OPENAI_API_KEY"),
								),
							),
							...set,
							...(localKey && { OPENAI_API_KEY: "local" }),
							ORCA_REPO: root,
						},
					);
					const n = (x: number) => x.toLocaleString("en-US");
					say(
						`Sample triage: ${n(triage.inputTokens)} input / ${n(triage.outputTokens)} output tokens, ${Math.round(triage.seconds)} s`,
					);
				} catch (e) {
					warn(`failed  Sample triage: ${(e as Error).message}`);
				}
		}

		say(
			"",
			`Done. Commit ${CONFIG_FILE} so your team triages the same way.`,
			`Next: ${NAME} triage "<ticket link or text>"`,
			`Web view: ${NAME} ui. Run bun run build in this clone once first.`,
		);
		return 0;
	}
}
