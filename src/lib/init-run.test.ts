import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { runInit, type SampleTriage } from "./init-run";
import { writeProfile } from "./profile";

// The sandbox the tests may run in refuses any file named .env, so they use another name.
const E = "fixture.env";
const KEY = "sk-ant-test-SECRET-9f3a";
const ANTHROPIC = [
	"claude-haiku-5-5",
	"claude-sonnet-5-5",
	"claude-opus-5-5",
	"claude-fable-5-2",
];
const LOCAL = ["llama3.2:latest", "qwen3:8b"];

// OpenAI model lists: every first candidate, only the second ones, and none of them.
const OPENAI: Record<string, string[]> = {
	first: [
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6-sol",
		"gpt-5.4-mini",
		"gpt-6-luna",
	],
	second: ["gpt-6-sol", "gpt-6-luna", "gpt-4.1"],
	none: ["gpt-4.1"],
};

// A local fake of /v1/models: Anthropic under /anthropic, an Ollama-like server under /local, OpenAI under /openai-<list>. The key "bad" gets a 401.
const seen: string[] = [];
const server = createServer((req, res) => {
	seen.push(req.url ?? "");
	const ids = req.url?.startsWith("/anthropic/v1/models")
		? ANTHROPIC
		: req.url === "/local/v1/models"
			? LOCAL
			: OPENAI[req.url?.match(/^\/openai-(\w+)\/v1\/models$/)?.[1] ?? ""];
	const status =
		req.headers.authorization === "Bearer bad" ? 401 : ids ? 200 : 404;
	res.writeHead(status, { "content-type": "application/json" });
	res.end(
		JSON.stringify(status === 200 ? { data: ids?.map((id) => ({ id })) } : {}),
	);
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());
const local = `${base}/local/v1`;
const env = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: `${base}/anthropic` };

const gitRepo = () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "init-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	return root;
};
const sink = () => {
	const s = new PassThrough();
	let text = "";
	s.on("data", (d) => {
		text += d;
	});
	return { s, text: () => text };
};

// No test reaches the real Asana API: a call without its own fake fails the test.
const noAsana = (async () => {
	throw new Error("unexpected Asana call");
}) as typeof fetch;
const asanaAnswer = (status: number, body: unknown) => {
	const calls: { url: string; auth: string | null }[] = [];
	const fetcher = (async (url: string, init?: RequestInit) => {
		calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	return { calls, fetcher };
};
const ASANA = "asana-secret-token";

// Runs init with typed lines as input; input running out stands for Ctrl+C.
async function init(
	argv: string[],
	o: {
		root?: string;
		cwd?: string;
		env?: Record<string, string>;
		lines?: string[];
		isTTY?: boolean;
		localServers?: [string, string][];
		sampleTriage?: SampleTriage;
		asanaFetch?: typeof fetch;
	} = {},
) {
	const root = o.root ?? gitRepo();
	const input = new PassThrough();
	input.end(o.lines?.map((l) => `${l}\n`).join("") ?? "");
	const out = sink();
	const err = sink();
	const code = await runInit(argv, {
		cwd: o.cwd ?? root,
		env: o.env ?? env,
		io: { input, out: out.s, err: err.s, isTTY: o.isTTY ?? false },
		localServers: o.localServers ?? [],
		envFile: E,
		sampleTriage: o.sampleTriage,
		asanaFetch: o.asanaFetch ?? noAsana,
	});
	const all = out.text() + err.text();
	assert.ok(
		!all.includes(KEY) && !all.includes("sk-typed"),
		"a key was printed",
	);
	return { code, out: out.text(), err: err.text(), root };
}
const files = (root: string) => readdirSync(root).sort();
const config = (root: string) =>
	JSON.parse(readFileSync(join(root, "orca.config.json"), "utf8"));

test("--yes writes the Anthropic preset from an env key, builds the profile, and leaves .env alone", async () => {
	const r = await init(["--yes"]);
	assert.equal(r.code, 0, r.err);
	assert.equal(r.err, "");
	assert.deepEqual(files(r.root), [".git", ".orca", "orca.config.json"]);
	const c = config(r.root);
	assert.deepEqual(c.providers, ["anthropic"]);
	assert.equal(c.triageModel, "anthropic:claude-sonnet-5-5");
	assert.equal(c.tiers.light, "anthropic:claude-haiku-5-5");
	assert.deepEqual(c.tracing, { enabled: false });
	assert.match(
		r.out,
		/^ok {2}Key works with Anthropic \(4 models available\)\.$/m,
	);
	assert.match(r.out, /tiers {13}Anthropic preset\n/);
	assert.match(
		r.out,
		new RegExp(`^ok  Wrote ${join(r.root, ".orca/profile.json")}: `, "m"),
	);
	assert.match(r.out, /Next: orca triage "<ticket link or text>"/);
});

test("without a terminal, the OpenAI flags name the standard model for triage", async () => {
	const r = await init(["--provider", "openai", "--tracing", "off"], {
		env: openai("first"),
	});
	assert.equal(r.code, 2);
	assert.match(r.err, / --triage-model openai:gpt-5\.4-mini /);
});

test("without a terminal and without --yes, init prints the flags to pass and exits 2", async () => {
	const r = await init(["--tracing", "off"]);
	assert.equal(r.code, 2);
	assert.equal(
		r.err,
		"orca init needs a terminal to ask questions. Pass the values as flags instead:\n  orca init --yes --provider anthropic --triage-model anthropic:claude-sonnet-5-5 --tracing off\n",
	);
	assert.deepEqual(files(r.root), [".git"]);
});

test("a failed check with --yes exits 1 and writes nothing", async () => {
	const r = await init(["--yes"], {
		env: { ...env, ANTHROPIC_API_KEY: "bad" },
	});
	assert.equal(r.code, 1);
	assert.equal(
		r.err,
		"failed  Anthropic rejected the key.\nThe key is wrong, revoked or for another provider.\nPaste it again, or create one at https://console.anthropic.com/settings/keys.\nNothing was written.\n",
	);
	assert.deepEqual(files(r.root), [".git"]);
});

test("an unknown model id with --yes names close matches and exits 1", async () => {
	const r = await init(["--yes", "--triage-model", "claude-opus-5"]);
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/^failed {2}Anthropic has no model by that id\.\nClose matches: claude-opus-5-5[^\n]*\nType one of them, or another id\.\nNothing was written\.\n$/,
	);
	assert.deepEqual(files(r.root), [".git"]);
});

test("with --yes a key comes only from the environment: missing, it exits 2", async () => {
	const r = await init(["--yes", "--provider", "openai"], { env: {} });
	assert.equal(r.code, 2);
	assert.equal(
		r.err,
		"failed  OPENAI_API_KEY is not set. With --yes, keys come only from your environment.\n",
	);
});

test("a key flag is refused with the reason, and an unknown flag exits 2", async () => {
	const k = await init(["--yes", "--api-key", "x"]);
	assert.equal(k.code, 2);
	assert.match(k.err, /Keys come only from the environment/);
	assert.match(k.err, /Usage: orca init/);
	const u = await init(["--yes", "--provider", "gemini"]);
	assert.equal(u.code, 2);
	assert.match(
		u.err,
		/^--provider takes anthropic, openai or openai-compatible\.\nUsage:/,
	);
});

test("--skip-checks warns, calls no server, and marks values as not checked", async () => {
	seen.length = 0;
	const r = await init(["--yes", "--skip-checks"]);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(seen, []);
	assert.equal(
		r.err,
		"warning  Checks skipped: keys, endpoints and model ids are saved unverified. Run orca init again online to check them.\n",
	);
	assert.match(
		r.out,
		/triageModel {7}anthropic:claude-sonnet-5-5 \(not checked\)/,
	);
});

test("outside a git repository init exits 2", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "init-")));
	const r = await init(["--yes"], { root: dir });
	assert.equal(r.code, 2);
	assert.equal(
		r.err,
		"failed  orca init runs inside a git repository. Run git init first, or cd into your project.\n",
	);
	assert.deepEqual(files(dir), []);
});

test("a tracked .env stops init with exit 1 before anything is written", async () => {
	const root = gitRepo();
	writeFileSync(join(root, E), "FOO=1\n");
	execFileSync("git", ["add", E], { cwd: root });
	const r = await init(["--yes"], { root });
	assert.equal(r.code, 1);
	assert.equal(
		r.err,
		"failed  fixture.env is tracked by git, so a key written there would be committed.\nUntrack it with git rm --cached fixture.env, then run orca init again.\n",
	);
	assert.deepEqual(files(root), [".git", "fixture.env"]);
});

test("an existing config that differs needs --force with --yes; the diff is printed and a rerun is up to date", async () => {
	const root = gitRepo();
	const before = JSON.stringify({ triageModel: "anthropic:claude-opus-5-5" });
	writeFileSync(join(root, "orca.config.json"), before);
	const r = await init(["--yes", "--triage-model", "claude-fable-5-2"], {
		root,
	});
	assert.equal(r.code, 1);
	assert.match(
		r.out,
		/triageModel {7}anthropic:claude-opus-5-5 → anthropic:claude-fable-5-2/,
	);
	assert.match(
		r.err,
		/failed {2}orca.config.json exists and differs. Pass --force to overwrite, or run orca init without --yes to review the diff.\n$/,
	);
	assert.equal(readFileSync(join(root, "orca.config.json"), "utf8"), before);

	const f = await init(
		["--yes", "--force", "--triage-model", "claude-fable-5-2"],
		{ root },
	);
	assert.equal(f.code, 0, f.err);
	assert.equal(config(root).triageModel, "anthropic:claude-fable-5-2");
	const again = await init(["--yes"], { root });
	assert.equal(again.code, 0);
	assert.equal(
		again.out,
		"ok  Key works with Anthropic (4 models available).\norca.config.json is already up to date.\n",
	);
});

test("--quiet hides notes but not warnings", async () => {
	const noisy = { ...env, ORCA_MODEL_STRONG: "anthropic:claude-haiku-5-5" };
	const loud = await init(["--yes", "--tracing", "otlp"], { env: noisy });
	assert.match(
		loud.err,
		/^note {2}ORCA_MODEL_STRONG from your environment overrides tiers.strong/m,
	);
	assert.match(loud.err, /^warning {2}Tracing is on but no endpoint is set/m);
	const quiet = await init(["--yes", "--tracing", "otlp", "--quiet"], {
		env: noisy,
	});
	assert.doesNotMatch(quiet.err, /note/);
	assert.match(quiet.err, /^warning {2}Tracing is on but no endpoint is set/m);
});

test("a light triage model warns on stderr, a standard one doesn't", async () => {
	const standard = await init(["--yes", "--triage-model", "claude-sonnet-5-5"]);
	assert.equal(standard.code, 0, standard.err);
	assert.equal(standard.err, "");
	const r = await init(["--yes", "--triage-model", "claude-haiku-5-5"]);
	assert.equal(r.code, 0, r.err);
	assert.equal(
		r.err,
		"warning  claude-haiku-5-5 is light tier. Triage quality may drop: risk and complexity can be under-rated, which gives a lighter setup than the ticket needs.\n",
	);
});

test("--yes with an OpenAI-compatible base URL saves it to .env with mode 600, keeping other lines", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, E),
		"# personal\nVITE_CONVEX_URL=http://127.0.0.1:3210\n",
	);
	writeFileSync(join(root, ".gitignore"), "node_modules\n");
	const r = await init(
		["--yes", "--provider", "openai-compatible", "--base-url", local],
		{ root, env: {} },
	);
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		new RegExp(`^ok  Connected to ${local} \\(2 models available\\)\\.$`, "m"),
	);
	assert.equal(config(root).triageModel, "openai:llama3.2:latest");
	assert.equal(
		readFileSync(join(root, E), "utf8"),
		`# personal\nVITE_CONVEX_URL=http://127.0.0.1:3210\nOPENAI_BASE_URL=${local}\nOPENAI_API_KEY=local\n`,
	);
	assert.equal(statSync(join(root, E)).mode & 0o777, 0o600);
	assert.equal(
		readFileSync(join(root, ".gitignore"), "utf8"),
		"node_modules\nfixture.env\n",
	);
});

test("openai-compatible without a key writes the placeholder only where no key exists", async () => {
	const root = gitRepo();
	writeFileSync(join(root, E), "OPENAI_API_KEY=mine\n");
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	const args = [
		"--yes",
		"--provider",
		"openai-compatible",
		"--base-url",
		local,
	];
	const kept = await init(args, { root, env: {} });
	assert.equal(kept.code, 0, kept.err);
	assert.equal(
		readFileSync(join(root, E), "utf8"),
		`OPENAI_API_KEY=mine\nOPENAI_BASE_URL=${local}\n`,
	);
	const fromEnv = await init(args, { env: { OPENAI_API_KEY: "sk-env" } });
	assert.equal(fromEnv.code, 0, fromEnv.err);
	assert.doesNotMatch(
		readFileSync(join(fromEnv.root, E), "utf8"),
		/OPENAI_API_KEY/,
	);
});

test("openai with openai-compatible as flags prints why and exits 2", async () => {
	const r = await init([
		"--yes",
		"--provider",
		"openai",
		"--provider",
		"openai-compatible",
	]);
	assert.equal(r.code, 2);
	assert.equal(
		r.err,
		"OpenAI and an OpenAI-compatible endpoint can't be used together: both go through OPENAI_BASE_URL.\n",
	);
	assert.deepEqual(files(r.root), [".git"]);
});

test("from a subfolder init writes to the git root; --dir writes where it points", async () => {
	const root = gitRepo();
	mkdirSync(join(root, "packages/web"), { recursive: true });
	const sub = await init(["--yes"], { root, cwd: join(root, "packages/web") });
	assert.equal(sub.code, 0, sub.err);
	assert.match(
		sub.out,
		new RegExp(
			`^Setting up orca in ${root} \\(git root\\)\\. Use --dir to choose another folder\\.\n`,
		),
	);
	assert.deepEqual(files(join(root, "packages/web")), []);
	const dir = await init(["--yes", "--dir", "packages/web"], { root });
	assert.equal(dir.code, 0, dir.err);
	assert.ok(files(join(root, "packages/web")).includes("orca.config.json"));
});

const tty = (lines: string[], o: Parameters<typeof init>[1] = {}) =>
	init([], { isTTY: true, lines, ...o });

test("interactive: detected key and local server are preselected; Enter through every step writes both providers", async () => {
	const r = await tty(["", "", "", "", "", "", "", "", ""], {
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(
		r.out,
		[
			"Found",
			"  ANTHROPIC_API_KEY   in your environment",
			`  Ollama              at ${base}/local`,
			"",
			"Providers (comma-separated, e.g. 1,3)",
			"  1  Anthropic                           key found",
			"  2  OpenAI                              (2 or 3, not both)",
			"  3  OpenAI-compatible (local or proxy)  Ollama found",
			"Choose [1,3]: ",
			"",
			"Use ANTHROPIC_API_KEY from your environment? [Y/n] ",
			"ok  Key works with Anthropic (4 models available).",
			`Base URL [${local}]: `,
			"API key, if the server needs one (Enter to skip): ",
			`ok  Connected to ${local} (2 models available).`,
			"",
			"Triage model",
			"  1  claude-fable-5-2    frontier",
			"  2  claude-opus-5-5     strong",
			"  3  claude-sonnet-5-5   standard (recommended)",
			"  4  another model id",
			"Choose 1-4 [3]: ",
			"",
			"Tier models for agents (Anthropic preset)",
			"  light      claude-haiku-5-5",
			"  standard   claude-sonnet-5-5",
			"  strong     claude-opus-5-5",
			"  frontier   claude-fable-5-2",
			"Use this preset? [Y/n/c to customize]: ",
			"",
			"Send traces to an OTLP backend (Langfuse, LangSmith, Phoenix)? [y/N] ",
			"",
			"note  Asana links need ASANA_TOKEN in fixture.env: create a personal access token in Asana under Settings, Apps, Developer apps. Without it, paste the ticket text.",
			"note  GitHub issue links aren't supported yet: paste the ticket text.",
			"",
			`Ready to write in ${r.root}`,
			"",
			"  orca.config.json    new, commit this",
			`    providers         anthropic, openai-compatible (${local})`,
			"    triageModel       anthropic:claude-sonnet-5-5",
			"    tiers             Anthropic preset",
			"    tracing           off",
			"",
			"  fixture.env         adds OPENAI_BASE_URL, adds OPENAI_API_KEY=local (a placeholder: the OpenAI client needs a key, your local server ignores it)",
			"                      file mode 600, adds fixture.env to .gitignore",
			"",
			"  .gitignore          adds fixture.env, other lines unchanged",
			"",
			"Write these files? [Y/n]: ",
			"ok  Wrote .gitignore",
			"ok  Wrote orca.config.json",
			"ok  Wrote fixture.env (mode 600)",
			"Building the repo profile (no model call)…",
			`ok  Wrote ${join(r.root, ".orca/profile.json")}: ${r.root.split("/").at(-1)}, 0 files, 0 areas, 0 test files.`,
			"",
			"Run a sample triage now? It calls claude-sonnet-5-5 once. [y/N] ",
			"",
			"Done. Commit orca.config.json so your team triages the same way.",
			'Next: orca triage "<ticket link or text>"',
			"Web view: orca ui. Run bun run build in this clone once first.",
			"",
		].join("\n"),
	);
	assert.deepEqual(config(r.root).providers, [
		"anthropic",
		"openai-compatible",
	]);
});

test("interactive: a typed key is checked, echoed by its last 4 characters only, and saved to .env with mode 600", async () => {
	const r = await tty(["1", "sk-typed-abcd1234", "", "", "", "", ""], {
		env: { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL },
	});
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/Anthropic API key \(input hidden\): \nok {2}Key …1234 works with Anthropic \(4 models available\)\./,
	);
	assert.match(r.out, / {2}fixture\.env {9}adds ANTHROPIC_API_KEY\n/);
	assert.equal(
		readFileSync(join(r.root, E), "utf8"),
		"ANTHROPIC_API_KEY=sk-typed-abcd1234\n",
	);
	assert.equal(statSync(join(r.root, E)).mode & 0o777, 0o600);
});

test("interactive: a rejected key asks again with Design's copy, and the third failure names Ctrl+C", async () => {
	const r = await tty(
		["1", "bad", "bad", "bad", "sk-typed-0000wxyz", "", "", "", "", ""],
		{
			env: { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL },
		},
	);
	assert.equal(r.code, 0, r.err);
	assert.equal(
		r.err,
		"failed  Anthropic rejected the key.\nThe key is wrong, revoked or for another provider.\nPaste it again, or create one at https://console.anthropic.com/settings/keys.\n".repeat(
			3,
		),
	);
	assert.equal(r.out.split("Ctrl+C quits without writing anything.").length, 2);
	assert.match(r.out, /Key …wxyz works with Anthropic/);
});

test("interactive: Ctrl+C at any question stops with exit 130 and leaves no file", async () => {
	for (const n of [0, 2, 5]) {
		const r = await tty(["", "", "", "", "", "", ""].slice(0, n));
		assert.equal(r.code, 130);
		assert.match(r.err, /Stopped\. Nothing was written\.\n$/);
		assert.deepEqual(files(r.root), [".git"]);
	}
	const late = await tty(["", "", "", "", "", ""]);
	assert.equal(late.code, 130);
	assert.equal(late.err, "Stopped. The files above were written.\n");
	assert.ok(files(late.root).includes("orca.config.json"));
});

test("interactive: the triage model takes a number, a unique prefix, or asks again", async () => {
	const r = await tty(["1", "", "claude", "9", "claude-o", "", "", "", ""]);
	assert.equal(r.code, 0, r.err);
	assert.equal(
		r.out.split("Type a number from 1 to 4, or a model id.").length,
		3,
	);
	assert.equal(config(r.root).triageModel, "anthropic:claude-opus-5-5");
	assert.doesNotMatch(r.err, /Triage quality may drop/);
});

test("interactive: customize asks each tier, and an unknown id is asked again with close matches", async () => {
	const r = await tty([
		"1",
		"",
		"",
		"c",
		"claude-haiku-5",
		"claude-haiku-5-5",
		"",
		"",
		"",
		"",
		"",
		"",
	]);
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.err,
		/^failed {2}Anthropic has no model by that id\.\nClose matches: claude-haiku-5-5/m,
	);
	assert.match(
		r.out,
		/light \[claude-haiku-5-5\]: claude-haiku-5\nlight \[claude-haiku-5-5\]: claude-haiku-5-5\nstandard /,
	);
	assert.equal(config(r.root).tiers.light, "anthropic:claude-haiku-5-5");
});

test("interactive: an existing config shows its diff and Enter on Update keeps it", async () => {
	const root = gitRepo();
	const before = JSON.stringify({ triageModel: "anthropic:claude-opus-5-5" });
	writeFileSync(join(root, "orca.config.json"), before);
	const r = await tty(["1", "", "1", "", "", ""], { root });
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/changed, commit this\n {4}triageModel {7}anthropic:claude-opus-5-5 → anthropic:claude-fable-5-2\n {4}providers {9}\(none\) → anthropic\n/,
	);
	assert.match(
		r.out,
		/Update orca\.config\.json\? \[y\/N\] \nNothing was written\.\n$/,
	);
	assert.equal(readFileSync(join(root, "orca.config.json"), "utf8"), before);
});

test("interactive: tracing with an OTLP endpoint saves the endpoint to .env", async () => {
	const r = await tty([
		"1",
		"",
		"",
		"",
		"y",
		"",
		"http://localhost:6006",
		"",
		"",
	]);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(config(r.root).tracing, { enabled: true, exporter: "otlp" });
	assert.equal(
		readFileSync(join(r.root, E), "utf8"),
		"OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006\n",
	);
});

test("interactive: the sample triage defaults to No, and Yes prints its tokens and seconds", async () => {
	const calls: string[] = [];
	const fake: SampleTriage = async (_root, model) => {
		calls.push(model);
		return { triage: { inputTokens: 7130, outputTokens: 1204, seconds: 17.6 } };
	};
	const no = await tty(["1", "", "", "", "", "", ""], { sampleTriage: fake });
	assert.equal(no.code, 0, no.err);
	assert.deepEqual(calls, []);
	const yes = await tty(["1", "", "", "", "", "", "y"], { sampleTriage: fake });
	assert.equal(yes.code, 0, yes.err);
	assert.deepEqual(calls, ["anthropic:claude-sonnet-5-5"]);
	assert.match(
		yes.out,
		/^Sample triage: 7,130 input \/ 1,204 output tokens, 18 s$/m,
	);
});

test("interactive: picking 2 and 3 asks again with why", async () => {
	const r = await tty(["2,3", "1,3", "", "", "", "", "", "", "", ""], {
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/Choose \[1,3\]: 2,3\nOpenAI and an OpenAI-compatible endpoint can't be used together: both go through OPENAI_BASE_URL\.\nPick 2 or 3, with or without 1\.\nChoose \[1,3\]: 1,3\n/,
	);
});

test("interactive: an OpenAI key and a local server preselect only the one found first", async () => {
	const r = await tty([], {
		env: { OPENAI_API_KEY: "sk-env-openai" },
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 130);
	assert.match(r.out, /\nChoose \[2\]: \n/);
});

const openai = (list: string) => ({
	OPENAI_API_KEY: "sk-env-openai",
	OPENAI_BASE_URL: `${base}/openai-${list}/v1`,
});

test("the OpenAI preset takes each tier's first candidate the key lists", async () => {
	const r = await init(["--yes", "--provider", "openai"], {
		env: openai("first"),
	});
	assert.equal(r.code, 0, r.err);
	const c = config(r.root);
	assert.equal(c.triageModel, "openai:gpt-5.4-mini");
	assert.deepEqual(c.tiers, {
		light: "openai:gpt-6-luna",
		standard: "openai:gpt-5.4-mini",
		strong: "openai:gpt-6.2-sol",
		frontier: "openai:gpt-6.2-astra",
	});
	assert.match(r.out, /tiers {13}OpenAI preset\n/);
});

test("the OpenAI preset falls back to the second candidate", async () => {
	const r = await init(["--yes", "--provider", "openai"], {
		env: openai("second"),
	});
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(config(r.root).tiers, {
		light: "openai:gpt-6-luna",
		standard: "openai:gpt-6-luna",
		strong: "openai:gpt-6-sol",
		frontier: "openai:gpt-6-sol",
	});
	// The triage default is the standard model, which is also the light one here: no light-tier warning.
	assert.equal(r.err, "");
});

test("with --yes, an OpenAI tier with no listed candidate exits 1 and names the flag", async () => {
	const r = await init(
		[
			"--yes",
			"--provider",
			"openai",
			"--triage-model",
			"gpt-4.1",
			"--tier",
			"light=gpt-4.1",
		],
		{ env: openai("none") },
	);
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/^failed {2}No standard model available to this key\. Pass --tier standard=<id>\.\nfailed {2}No strong model available to this key\. Pass --tier strong=<id>\.\nfailed {2}No frontier model available to this key\. Pass --tier frontier=<id>\.\nNothing was written\.\n$/,
	);
	assert.doesNotMatch(r.err, /No light model/);
	assert.match(r.err, /Nothing was written\.\n$/);
	assert.deepEqual(files(r.root), [".git"]);
});

test("a key-shaped flag value or argument exits 2 and is never echoed", async () => {
	const long = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0";
	for (const args of [
		["--yes", "sk-ant-SECRETa1"],
		["--yes", "--provider", "sk-proj-SECRETa1"],
		["--yes", "--triage-model", "sk_live_SECRETa1"],
		["--yes", "--tier", "light=sk-SECRETa1"],
		["--yes", "--skip-checks", `--triage-model=${long}`],
	]) {
		const r = await init(args);
		assert.equal(r.code, 2, args.join(" "));
		assert.equal(
			r.err,
			"failed  That looks like an API key. Keys go in fixture.env or your environment, never in flags.\nIf it was a real key, it is now in your shell history: rotate it.\n",
		);
		assert.doesNotMatch(r.out + r.err, /SECRET|A1b2/);
		assert.deepEqual(files(r.root), [".git"]);
	}
});

test("a stray argument is refused without echoing it", async () => {
	const r = await init(["--yes", "hello-there"]);
	assert.equal(r.code, 2);
	assert.doesNotMatch(r.err, /hello-there/);
	assert.match(r.err, /^orca init takes only flags\.\nUsage: orca init/);
});

test("the flag hint shows a base URL without credentials or query", async () => {
	const r = await init([
		"--provider",
		"openai-compatible",
		"--base-url",
		"http://me:hunter2@localhost:1/v1?t=t0k",
	]);
	assert.equal(r.code, 2);
	assert.match(r.err, /--base-url http:\/\/localhost:1\/v1\n/);
	assert.doesNotMatch(r.err, /hunter2|t0k/);
});

test("a failed profile build after the write exits 1 and says the config is saved", async () => {
	const root = gitRepo();
	writeFileSync(join(root, ".orca"), "not a folder");
	const r = await init(["--yes"], { root });
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/^failed {2}Wrote the files, but the profile build failed: .+\.\nYour config is saved; only the profile is missing\.\nRun orca profile to build it\.\n$/,
	);
	assert.ok(files(root).includes("orca.config.json"));
});

test("an up-to-date config still builds a missing profile", async () => {
	const root = gitRepo();
	assert.equal((await init(["--yes"], { root })).code, 0);
	rmSync(join(root, ".orca"), { recursive: true });
	const r = await init(["--yes"], { root });
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /orca\.config\.json is already up to date\.\n/);
	assert.match(r.out, /^ok {2}Wrote .*\.orca\/profile\.json: /m);
	assert.ok(files(join(root, ".orca")).includes("profile.json"));
});

test("--yes with no keys preselects a running local server", async () => {
	const r = await init(["--yes"], {
		env: {},
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(config(r.root).providers, ["openai-compatible"]);
	assert.match(
		readFileSync(join(r.root, E), "utf8"),
		new RegExp(`^OPENAI_BASE_URL=${local}$`, "m"),
	);
});

test("--base-url implies openai-compatible, and refuses a provider list without it", async () => {
	const r = await init(["--yes", "--base-url", local], { env: {} });
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(config(r.root).providers, ["openai-compatible"]);
	const bad = await init([
		"--yes",
		"--provider",
		"anthropic",
		"--base-url",
		local,
	]);
	assert.equal(bad.code, 2);
	assert.match(
		bad.err,
		/^--base-url is only read for openai-compatible: add --provider openai-compatible\.\nUsage: orca init/,
	);
});

test("a repeated --provider is written once", async () => {
	const r = await init([
		"--yes",
		"--provider",
		"anthropic",
		"--provider",
		"anthropic",
	]);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(config(r.root).providers, ["anthropic"]);
});

test("env override notes are printed against the config being written", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ tiers: { strong: "anthropic:claude-opus-5-5" } }),
	);
	const both = sink();
	const code = await runInit(["--yes", "--force"], {
		cwd: root,
		env: { ...env, ORCA_MODEL_STRONG: "anthropic:claude-haiku-5-5" },
		io: { input: new PassThrough(), out: both.s, err: both.s, isTTY: false },
		localServers: [],
	});
	assert.equal(code, 0, both.text());
	assert.match(
		both.text(),
		/^note {2}ORCA_MODEL_STRONG from your environment overrides tiers\.strong in orca\.config\.json \(anthropic:claude-haiku-5-5 instead of anthropic:claude-opus-5-5\)\.$/m,
	);
});

test("the flag hint adds --force for a config that differs, and never prints a <placeholder>", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ triageModel: "anthropic:claude-opus-5-5" }),
	);
	const differs = await init(["--triage-model", "anthropic:claude-fable-5-2"], {
		root,
	});
	assert.equal(differs.code, 2);
	assert.match(differs.err, / --force\n$/);
	const local = await init(["--provider", "openai-compatible"], { env: {} });
	assert.equal(local.code, 2);
	assert.doesNotMatch(local.err, /</);
	assert.match(
		local.err,
		/\nAdd --triage-model with a model id your server lists\.\n$/,
	);
});

test("an unreadable orca.config.json exits 1 without --force, and --force replaces it", async () => {
	const root = gitRepo();
	writeFileSync(join(root, "orca.config.json"), "{oops");
	const r = await init(["--yes"], { root });
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/^failed {2}orca\.config\.json can't be read: [^\n]+[^.]\.\nFix the file, or pass --force to replace it\.\n$/,
	);
	const f = await init(["--yes", "--force"], { root });
	assert.equal(f.code, 0, f.err);
	assert.match(
		f.out,
		/\n {2}orca\.config\.json {4}replaced \(the old file could not be read\)\n {4}providers {9}anthropic\n/,
	);
	assert.equal(config(root).triageModel, "anthropic:claude-sonnet-5-5");
});

test("a symlinked .env is refused with exit 1 and nothing written", async () => {
	const root = gitRepo();
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "init-out-")));
	writeFileSync(join(outside, "env"), "");
	symlinkSync(join(outside, "env"), join(root, E));
	const r = await init(
		["--yes", "--provider", "openai-compatible", "--base-url", local],
		{ root, env: {} },
	);
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/^failed {2}fixture\.env is a symlink, so orca init won't write through it\.\n/,
	);
	assert.deepEqual(files(root), [".git", "fixture.env"]);
	assert.equal(readFileSync(join(outside, "env"), "utf8"), "");
});

test("init checks the OpenAI base URL LangChain reads first, OPENAI_API_BASE", async () => {
	const r = await init(["--yes", "--provider", "openai-compatible"], {
		env: { OPENAI_API_BASE: local, OPENAI_BASE_URL: `${base}/nowhere/v1` },
	});
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, new RegExp(`Connected to ${local} `));
});

test("with --force, an unreadable config is replaced and a directory there is refused", async () => {
	const root = gitRepo();
	writeFileSync(join(root, "orca.config.json"), "{}", { mode: 0o000 });
	const r = await init(["--yes", "--force"], { root });
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/orca\.config\.json {4}replaced \(the old file could not be read\)/,
	);
	const dir = gitRepo();
	mkdirSync(join(dir, "orca.config.json"));
	const d = await init(["--yes", "--force"], { root: dir });
	assert.equal(d.code, 1);
	assert.match(d.err, /^failed {2}orca\.config\.json is a directory/);
});

test("no triage model to default to: the hint has no raw argv, URL secrets or angle brackets", async () => {
	const r = await init(
		[
			"--yes",
			"--skip-checks",
			"--provider",
			"openai-compatible",
			"--base-url",
			"http://me:pw@localhost:9/v1?t=x",
		],
		{ env: {} },
	);
	assert.equal(r.code, 2);
	assert.doesNotMatch(r.err, /pw|t=x|</);
	assert.match(r.err, /--base-url http:\/\/localhost:9\/v1 /);
	assert.match(
		r.err,
		/\nAdd --triage-model with a model id your server lists\.\n$/,
	);
});

test("the key heuristic passes long model ids and refuses Google and Mistral-style keys", async () => {
	const ok = await init(
		[
			"--yes",
			"--skip-checks",
			"--provider",
			"openai-compatible",
			"--base-url",
			local,
			"--triage-model",
			"gemini-2.5-flash-preview-native-audio-dialog",
		],
		{ env: {} },
	);
	assert.equal(ok.code, 0, ok.err);
	for (const k of ["AIzaSyD-shortish", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY"]) {
		const r = await init(["--yes", "--triage-model", k]);
		assert.equal(r.code, 2);
		assert.ok(!r.err.includes(k));
	}
	for (const args of [
		["--provider", "nope-x"],
		["--tracing", "nope-x"],
		["--tier", "nope-x"],
	]) {
		const r = await init(["--yes", ...args]);
		assert.equal(r.code, 2);
		assert.ok(!r.err.includes("nope-x"), r.err);
	}
});

test("Checking key… prints while the check runs, not after it", async () => {
	const slow = createServer((_req, res) => {
		setTimeout(() => res.end(JSON.stringify({ data: [] })), 700);
	});
	await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
	const out = sink();
	const err = sink();
	const run = runInit(["--yes", "--provider", "anthropic"], {
		cwd: gitRepo(),
		env: {
			ANTHROPIC_API_KEY: "sk-x",
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${(slow.address() as AddressInfo).port}`,
		},
		io: { input: new PassThrough(), out: out.s, err: err.s, isTTY: false },
		localServers: [],
	});
	await new Promise((r) => setTimeout(r, 500));
	assert.match(out.text(), /Checking key with Anthropic…/);
	await run;
	slow.close();
});

test("an OPENAI_API_BASE that differs from the checked base URL stops init", async () => {
	const r = await init(
		["--yes", "--provider", "openai-compatible", "--base-url", local],
		{
			env: { OPENAI_API_BASE: "http://other:1/v1" },
		},
	);
	assert.equal(r.code, 1);
	assert.equal(
		r.err,
		"failed  OPENAI_API_BASE is set to http://other:1/v1 and wins over OPENAI_BASE_URL.\nUnset it, or pass --base-url with that value.\nNothing was written.\n",
	);
});

test("from a subfolder, the root .env counts as the environment", async () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), `OPENAI_BASE_URL=${local}\n`, {
		mode: 0o600,
	});
	mkdirSync(join(root, "sub"));
	const r = await init(
		["--yes", "--provider", "openai-compatible", "--triage-model", "qwen3:8b"],
		{
			root,
			cwd: join(root, "sub"),
			env: {},
		},
	);
	assert.equal(r.code, 0, r.err);
	assert.match(
		readFileSync(join(root, E), "utf8"),
		new RegExp(`^OPENAI_BASE_URL=${local}\\nOPENAI_API_KEY=local\\n$`),
	);
});

test("local servers are probed only when the answer can matter", async () => {
	let hits = 0;
	const probe = createServer((_req, res) => {
		hits++;
		res.end(JSON.stringify({ data: [] }));
	});
	await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(probe.address() as AddressInfo).port}/v1`;
	for (const args of [["--skip-checks"], ["--provider", "anthropic"]])
		await init(["--yes", ...args], { localServers: [["Ollama", url]] });
	probe.close();
	assert.equal(hits, 0);
});

test("the profile is written through a temp file and a rename", async () => {
	const root = gitRepo();
	await writeProfile(root);
	const ino = statSync(join(root, ".orca/profile.json")).ino;
	await writeProfile(root);
	assert.notEqual(statSync(join(root, ".orca/profile.json")).ino, ino);
	assert.deepEqual(readdirSync(join(root, ".orca")), ["profile.json"]);
});

test("--provider openai-compatible, or one in the old config, probes local servers for the default base URL", async () => {
	const servers: [string, string][] = [
		["Ollama", `${base}/nope/v1`],
		["LM Studio", local],
	];
	const flag = await init(["--yes", "--provider", "openai-compatible"], {
		env: {},
		localServers: servers,
	});
	assert.equal(flag.code, 0, flag.err);
	assert.match(
		readFileSync(join(flag.root, E), "utf8"),
		new RegExp(`^OPENAI_BASE_URL=${local}$`, "m"),
	);
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ providers: ["openai-compatible"] }),
	);
	const old = await init(["--yes", "--force"], {
		root,
		env: {},
		localServers: servers,
	});
	assert.equal(old.code, 0, old.err);
	assert.match(
		readFileSync(join(root, E), "utf8"),
		new RegExp(`^OPENAI_BASE_URL=${local}$`, "m"),
	);
});

test("a lowercase hex key or a pplx- key in a flag is refused as a key", async () => {
	for (const v of [
		"0123456789abcdef0123456789abcdef01234567",
		"pplx-SECRETa1",
	]) {
		const r = await init(["--yes", "--skip-checks", "--triage-model", v]);
		assert.equal(r.code, 2, v);
		assert.match(r.err, /^failed {2}That looks like an API key\./);
	}
});

test("notes about the old config are not printed when the run changes it", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ tracing: { enabled: true, exporter: "otlp" } }),
	);
	const r = await init(["--yes", "--force", "--tracing", "off"], { root });
	assert.equal(r.code, 0, r.err);
	assert.doesNotMatch(r.err, /Tracing is on/);
});

test("interactive: an OpenAI tier with no listed candidate is asked first, with no default", async () => {
	const r = await tty(
		[
			"2",
			"",
			"gpt-4.1",
			"",
			"gpt-4.1",
			"gpt-4.1",
			"gpt-4.1",
			"gpt-4.1",
			"",
			"",
			"",
			"",
		],
		{ env: openai("none") },
	);
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, / {2}light {6}\(none available to this key\)\n/);
	assert.match(
		r.out,
		/\nlight: \nlight: gpt-4\.1\nstandard: gpt-4\.1\nstrong: gpt-4\.1\nfrontier: gpt-4\.1\nUse this preset\? /,
	);
	assert.deepEqual(
		Object.values(config(r.root).tiers),
		Array(4).fill("openai:gpt-4.1"),
	);
});

test("interactive: --tier with a preset gap still asks the missing tiers", async () => {
	const r = await init(["--tier", "light=gpt-4.1"], {
		isTTY: true,
		env: openai("none"),
		lines: ["2", "", "gpt-4.1", "gpt-4.1", "gpt-4.1", "gpt-4.1", "", "", ""],
	});
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(
		Object.values(config(r.root).tiers),
		Array(4).fill("openai:gpt-4.1"),
	);
});

test("interactive: a local model as triage model warns, and the sample triage gets the local placeholder key", async () => {
	const seenEnv: Record<string, string>[] = [];
	const fake: SampleTriage = async (_root, _model, e) => {
		seenEnv.push(e);
		return { triage: { inputTokens: 1, outputTokens: 1, seconds: 1 } };
	};
	const r = await tty(["", "", "", "", "", "", "", "", "", "", "y"], {
		env: {},
		localServers: [["Ollama", local]],
		sampleTriage: fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(seenEnv[0]?.OPENAI_API_KEY, "local");
	assert.match(
		r.err,
		/^warning {2}llama3\.2:latest is a local model with no tier\. Triage quality depends on it: risk and complexity can be under-rated\.$/m,
	);
});

test("interactive: the env OpenAI key isn't sent to a typed remote base URL without asking", async () => {
	const r = await tty(["3", "http://example.invalid/v1"], {
		env: { OPENAI_API_KEY: "sk-env-openai" },
	});
	assert.match(
		r.out,
		/Base URL \[[^\]]*\]: http:\/\/example\.invalid\/v1\nUse OPENAI_API_KEY from your environment\? \[Y\/n\]/,
	);
});

test("interactive: after a failure that isn't about the key, the env key is offered again", async () => {
	const r = await tty(["1", "", ""], {
		env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: `${base}/nowhere` },
	});
	assert.equal(
		r.out.match(/Use ANTHROPIC_API_KEY from your environment/g)?.length,
		3,
	);
	assert.doesNotMatch(r.out, /API key \(input hidden\)/);
});

test("interactive: a typed key that a shell key overrides warns, and a short key shows no last 4", async () => {
	const r = await tty(["1", "n", "abc12345", "", "", "", "", ""]);
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /\nok {2}Key works with Anthropic/);
	assert.match(
		r.err,
		/^warning {2}ANTHROPIC_API_KEY in your shell overrides fixture\.env\. Unset it, or the old key keeps being used\.$/m,
	);
});

test("interactive: tracing on in the config defaults the question to yes", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ tracing: { enabled: true, exporter: "otlp" } }),
	);
	const r = await tty(["1", "", "", ""], { root });
	assert.match(r.out, /Phoenix\)\? \[Y\/n\]/);
});

test("interactive: a failing --triage-model shows the list and has no failing default", async () => {
	const r = await init(["--triage-model", "claude-nope"], {
		isTTY: true,
		lines: ["1", ""],
	});
	assert.match(
		r.out,
		/\n {2}1 {2}claude-fable-5-2 {4}frontier\n[\s\S]*Choose 1-4 \[3\]: /,
	);
});

test("interactive: the file exporter uses the default trace file without asking", async () => {
	const r = await tty(["1", "", "", "", "y", "2", "", ""]);
	assert.equal(r.code, 0, r.err);
	assert.doesNotMatch(r.out, /Trace file/);
	assert.match(r.out, / {4}tracing {11}file \(\.orca\/traces\.jsonl\)\n/);
});

test("interactive: --force still asks before writing", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ triageModel: "anthropic:claude-opus-5-5" }),
	);
	const r = await init(["--force"], {
		root,
		isTTY: true,
		lines: ["1", "", "1", "", "", ""],
	});
	assert.match(
		r.out,
		/Update orca\.config\.json\? \[y\/N\] \nNothing was written\.\n$/,
	);
});

test("interactive: no Found header without lines under it", async () => {
	const r = await init(["--base-url", local], {
		isTTY: true,
		env: {},
		lines: [],
	});
	assert.doesNotMatch(r.out, /^Found/);
});

test("interactive: the preset question repeats on an invalid answer", async () => {
	const r = await tty(["1", "", "", "x", "", "", "", ""]);
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/Use this preset\? \[Y\/n\/c to customize\]: x\nType y, n or c\.\n/,
	);
});

test("interactive: with providers in the old config, local servers are still probed for the base URL", async () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ providers: ["anthropic"] }),
	);
	const r = await tty(["3", "", "", "", "", "", "", "", ""], {
		root,
		env: {},
		localServers: [
			["Ollama", `${base}/nope/v1`],
			["LM Studio", local],
		],
	});
	assert.match(r.out, new RegExp(`\\nBase URL \\[${local}\\]: `));
});

test("interactive: a local server that rejects the env key asks for a key instead of looping", async () => {
	const r = await tty(["3", ...Array(15).fill("")], {
		env: { OPENAI_API_KEY: "bad" },
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.out,
		/\nAPI key, if the server needs one \(Enter to skip\): \nok {2}Connected to /,
	);
});

test("interactive: a base URL that only looks local asks before sending the env key", async () => {
	const r = await init(["--skip-checks"], {
		isTTY: true,
		env: { OPENAI_API_KEY: "sk-env" },
		lines: ["3", "http://localhost:1@evil.example/v1", "n", ""],
	});
	assert.match(
		r.out,
		/\nUse OPENAI_API_KEY from your environment\? \[Y\/n\] n\nAPI key, if the server needs one/,
	);
});

test("interactive: the sample triage gets the root env file and the repo of --dir", async () => {
	const seenEnv: Record<string, string>[] = [];
	const fake: SampleTriage = async (_root, _model, e) => {
		seenEnv.push(e);
		return { triage: { inputTokens: 1, outputTokens: 1, seconds: 1 } };
	};
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), "SAMPLE_VAR=from-root\n", { mode: 0o600 });
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "init-cwd-")));
	const r = await init(["--dir", root], {
		root,
		cwd,
		isTTY: true,
		lines: ["1", "", "", "", "", "", "y"],
		sampleTriage: fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(seenEnv[0]?.SAMPLE_VAR, "from-root");
	assert.equal(seenEnv[0]?.ORCA_REPO, root);
});

test("interactive: a local triage model warns even with a hosted provider chosen too", async () => {
	const r = await tty(
		["", "", "", "", "llama3.2:latest", ...Array(10).fill("")],
		{
			localServers: [["Ollama", local]],
		},
	);
	assert.equal(r.code, 0, r.err);
	assert.equal(config(r.root).triageModel, "openai:llama3.2:latest");
	assert.match(
		r.err,
		/^warning {2}llama3\.2:latest is a local model with no tier\./m,
	);
});

test("interactive: after a failed triage model, the default is the first option that passes", async () => {
	const only = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }));
	});
	await new Promise<void>((done) => only.listen(0, "127.0.0.1", done));
	const r = await tty(["1", "", "", ""], {
		env: {
			ANTHROPIC_API_KEY: KEY,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${(only.address() as AddressInfo).port}`,
		},
	});
	only.close();
	assert.match(r.out, /\nChoose 1-4 \[3\]: \nChoose 1-4 \[2\]: /, r.err);
});

test("interactive: the sample triage uses a typed key, and init warns that the shell key overrides it later", async () => {
	const seenEnv: Record<string, string>[] = [];
	const fake: SampleTriage = async (_root, _model, e) => {
		seenEnv.push(e);
		return { triage: { inputTokens: 1, outputTokens: 1, seconds: 1 } };
	};
	const r = await tty(["1", "n", "sk-typed-abcd1234", "", "", "", "", "y"], {
		sampleTriage: fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(seenEnv[0]?.ANTHROPIC_API_KEY, "sk-typed-abcd1234");
	assert.match(
		r.err,
		/^warning {2}ANTHROPIC_API_KEY in your shell overrides fixture\.env\./m,
	);
});

const sampleSpy = () => {
	const seen: Record<string, string>[] = [];
	const fake: SampleTriage = async (_root, _model, e) => {
		seen.push(e);
		return { triage: { inputTokens: 1, outputTokens: 1, seconds: 1 } };
	};
	return { seen, fake };
};

test("interactive: a declined shell key isn't sent by the sample to the chosen server", async () => {
	const s = sampleSpy();
	const r = await init(["--skip-checks"], {
		isTTY: true,
		env: { OPENAI_API_KEY: "sk-real" },
		lines: [
			"3",
			"http://vllm.lan/v1",
			"n",
			"",
			"1",
			"llama3",
			"",
			"",
			"",
			"",
			"",
			"",
			"y",
		],
		sampleTriage: s.fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(s.seen[0]?.OPENAI_API_KEY, "local");
	assert.equal(s.seen[0]?.OPENAI_BASE_URL, "http://vllm.lan/v1");
});

test("interactive: a typed base URL wins over the shell's in the sample, with a warning", async () => {
	const s = sampleSpy();
	const r = await tty(["3", local, "lm-secret", ...Array(7).fill(""), "y"], {
		env: { OPENAI_BASE_URL: "https://gateway.corp/v1" },
		sampleTriage: s.fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(s.seen[0]?.OPENAI_BASE_URL, local, r.out);
	assert.equal(s.seen[0]?.OPENAI_API_KEY, "lm-secret");
	assert.match(
		r.err,
		/^warning {2}OPENAI_BASE_URL in your shell overrides fixture\.env\./m,
	);
});

test("interactive: a rejected env-file key replaced by a typed one is used by the sample, with no shell warning", async () => {
	const s = sampleSpy();
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), "ANTHROPIC_API_KEY=bad\n", { mode: 0o600 });
	const r = await tty(["1", "", "sk-typed-new1234", "", "", "", "", "y"], {
		root,
		// Bun loads the cwd's .env into the environment, so the file's value is there too.
		env: {
			ANTHROPIC_API_KEY: "bad",
			ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
		},
		sampleTriage: s.fake,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(s.seen[0]?.ANTHROPIC_API_KEY, "sk-typed-new1234");
	assert.doesNotMatch(r.err, /in your shell overrides/);
});

test("interactive: a failed check that asked nothing asks next time instead of retrying forever", async () => {
	const closed = createServer();
	await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/v1`;
	await new Promise((done) => closed.close(done));
	const r = await init(["--base-url", url], {
		isTTY: true,
		env: { OPENAI_API_KEY: "sk-env" },
		lines: [""],
	});
	assert.equal(r.code, 130);
	assert.match(r.out, /\nBase URL \[/);
});

test("interactive: a rejected env-file key that the user skips is replaced by the placeholder", async () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), "OPENAI_API_KEY=bad\n", { mode: 0o600 });
	const r = await tty(["3", ...Array(14).fill("")], {
		root,
		env: { OPENAI_API_KEY: "bad" },
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.match(readFileSync(join(root, E), "utf8"), /^OPENAI_API_KEY=local$/m);
});

test("interactive: a rejected shell key that the user skips warns that it keeps winning", async () => {
	const r = await tty(["3", ...Array(14).fill("")], {
		env: { OPENAI_API_KEY: "bad" },
		localServers: [["Ollama", local]],
	});
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.err,
		/^warning {2}OPENAI_API_KEY in your shell overrides fixture\.env\./m,
	);
});

test("interactive: when every triage option fails, the prompt shows no default", async () => {
	const none = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "claude-other" }] }));
	});
	await new Promise<void>((done) => none.listen(0, "127.0.0.1", done));
	const r = await tty(["1", "", ""], {
		env: {
			ANTHROPIC_API_KEY: KEY,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${(none.address() as AddressInfo).port}`,
		},
	});
	none.close();
	assert.match(r.out, /\nChoose 1-4 \[3\]: \nChoose 1-4: \n/);
});

test("interactive: a working ASANA_TOKEN is checked against Asana and named", async () => {
	const a = asanaAnswer(200, { data: { name: "Ada" } });
	const r = await tty(["", "", "", "", "", "", ""], {
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: a.fetcher,
	});
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /\nok {2}Asana token works \(Ada\)\.\n/);
	assert.match(r.out, /note {2}GitHub issue links aren't supported yet/);
	assert.deepEqual(a.calls, [
		{
			url: "https://app.asana.com/api/1.0/users/me?opt_fields=name",
			auth: `Bearer ${ASANA}`,
		},
	]);
	assert.ok(!(r.out + r.err).includes(ASANA));
});

const enter = ["", "", "", "", "", "", ""];

test("interactive: a rejected token warns with the place it came from, and the files are still written", async () => {
	// From the .env file only.
	let root = gitRepo();
	writeFileSync(join(root, E), `ASANA_TOKEN=${ASANA}\n`, { mode: 0o600 });
	let r = await tty(enter, {
		root,
		asanaFetch: asanaAnswer(401, {}).fetcher,
	});
	assert.equal(r.code, 0, r.err);
	assert.match(
		r.err,
		/^warning {2}Asana answered 401: check ASANA_TOKEN in fixture\.env\. Until then, paste the ticket text\.$/m,
	);
	assert.ok(existsSync(join(r.root, "orca.config.json")));
	// From the shell, which wins over the file: editing the file would change nothing.
	root = gitRepo();
	writeFileSync(join(root, E), "ASANA_TOKEN=from-file\n", { mode: 0o600 });
	r = await tty(enter, {
		root,
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: asanaAnswer(403, {}).fetcher,
	});
	assert.match(
		r.err,
		/^warning {2}Asana answered 403: check ASANA_TOKEN in your shell environment\. Until then, paste the ticket text\.$/m,
	);
	assert.ok(!(r.out + r.err).includes(ASANA));
});

test("interactive: an Asana outage or a failed connection doesn't blame the token, and never shows it", async () => {
	const busy = await tty(enter, {
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: asanaAnswer(503, {}).fetcher,
	});
	assert.match(
		busy.err,
		/^warning {2}Asana answered 503: Asana is busy or down, try again later\. Until then, paste the ticket text\.$/m,
	);
	const down = await tty(enter, {
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: (async () => {
			throw new TypeError(`invalid header value "Bearer ${ASANA}"`);
		}) as typeof fetch,
	});
	assert.equal(down.code, 0, down.err);
	assert.match(
		down.err,
		/^warning {2}Could not reach Asana \(TypeError\)\. Until then, paste the ticket text\.$/m,
	);
	assert.ok(!(down.out + down.err).includes(ASANA));
});

test("--yes prints no ticket-source lines and makes no call; --skip-checks makes no call; --quiet hides the notes", async () => {
	const yes = asanaAnswer(200, { data: { name: "Ada" } });
	let r = await init(["--yes"], {
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: yes.fetcher,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(yes.calls.length, 0);
	assert.doesNotMatch(r.out + r.err, /Asana|GitHub issue/);

	const skip = asanaAnswer(200, { data: { name: "Ada" } });
	r = await init(["--skip-checks"], {
		isTTY: true,
		lines: enter,
		env: { ...env, ASANA_TOKEN: ASANA },
		asanaFetch: skip.fetcher,
	});
	assert.equal(r.code, 0, r.err);
	assert.equal(skip.calls.length, 0);
	assert.match(r.out, /note {2}GitHub issue links aren't supported yet/);

	r = await init(["--quiet"], { isTTY: true, lines: enter });
	assert.equal(r.code, 0, r.err);
	assert.doesNotMatch(r.out, /ASANA_TOKEN|GitHub issue/);
	assert.doesNotMatch(r.out, /\n\n\n/);
});
