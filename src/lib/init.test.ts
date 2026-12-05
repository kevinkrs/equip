import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
	lstatSync,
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type Answers,
	ENV_FILE,
	envTracked as envTrackedAt,
	isGitRepo,
	planFiles as planFilesAt,
	summary,
	upToDate,
	writeFiles,
} from "./init";

// The sandbox the tests may run in refuses any file named .env, so they use another name.
const E = "fixture.env";
const planFiles = (root: string, a: Answers, replace = false) =>
	planFilesAt(root, a, replace, E);
const envTracked = (root: string) => envTrackedAt(root, E);

const gitRepo = () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "init-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	return root;
};

const tiers = {
	light: "anthropic:claude-haiku-5-5",
	standard: "anthropic:claude-sonnet-5-5",
	strong: "anthropic:claude-opus-5-5",
	frontier: "anthropic:claude-fable-5-2",
};
const answers = (a: Partial<Answers> = {}): Answers => ({
	providers: ["anthropic"],
	triageModel: "anthropic:claude-fable-5-2",
	tiers,
	tracing: { enabled: false, exporter: "otlp" },
	env: {},
	...a,
});

test("a new config is planned in memory and written only by writeFiles", () => {
	const root = gitRepo();
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	assert.deepEqual(readdirSync(root), [".git"]);
	assert.equal(
		summary(p, { tiers: "Anthropic preset" }),
		[
			`Ready to write in ${root}`,
			"",
			"  orca.config.json    new, commit this",
			"    providers         anthropic",
			"    triageModel       anthropic:claude-fable-5-2",
			"    tiers             Anthropic preset",
			"    tracing           off",
			"",
			"  fixture.env         adds ANTHROPIC_API_KEY",
			"                      file mode 600, adds fixture.env to .gitignore",
			"",
			"  .gitignore          adds fixture.env, other lines unchanged",
		].join("\n"),
	);
	assert.deepEqual(writeFiles(p), [
		"ok  Wrote .gitignore",
		"ok  Wrote orca.config.json",
		"ok  Wrote fixture.env (mode 600)",
	]);
	const config = JSON.parse(
		readFileSync(join(root, "orca.config.json"), "utf8"),
	);
	assert.equal(config.triageModel, "anthropic:claude-fable-5-2");
	assert.match(config.$schema, /orca-config-1\.json$/);
	assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "fixture.env\n");
	assert.deepEqual(readdirSync(root).sort(), [
		".git",
		".gitignore",
		"fixture.env",
		"orca.config.json",
	]);
});

test(".env keeps every line it doesn't own, updates its own in place, and gets mode 600", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "node_modules\nfixture.env");
	writeFileSync(
		join(root, E),
		"# mine\nVITE_CONVEX_URL=http://127.0.0.1:3210\nexport OPENAI_API_KEY=old\nFOO=bar",
		{ mode: 0o644 },
	);
	const p = planFiles(
		root,
		answers({
			providers: ["openai-compatible"],
			env: {
				OPENAI_API_KEY: "sk-new",
				OPENAI_BASE_URL: "http://localhost:11434/v1",
			},
		}),
	);
	assert.equal(p.gitignore, undefined);
	assert.match(
		summary(p, { tiers: "custom", baseUrl: "http://localhost:11434/v1" }),
		/providers {9}openai-compatible \(http:\/\/localhost:11434\/v1\)\n[\s\S]*fixture\.env {9}updates OPENAI_API_KEY, adds OPENAI_BASE_URL, other lines unchanged\n {22}file mode 600, already in \.gitignore/,
	);
	assert.ok(!summary(p, { tiers: "custom" }).includes("sk-new"));
	writeFiles(p);
	assert.equal(
		readFileSync(join(root, E), "utf8"),
		"# mine\nVITE_CONVEX_URL=http://127.0.0.1:3210\nexport OPENAI_API_KEY=sk-new\nFOO=bar\nOPENAI_BASE_URL=http://localhost:11434/v1\n",
	);
	assert.equal(statSync(join(root, E)).mode & 0o777, 0o600);
	assert.equal(
		readFileSync(join(root, ".gitignore"), "utf8"),
		"node_modules\nfixture.env",
	);
});

test("an existing config shows only the changed keys and keeps keys init doesn't set", () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({
			providers: ["anthropic"],
			triageModel: "anthropic:claude-sonnet-5-5",
			harness: "model",
			tiers,
			tracing: { enabled: false, exporter: "otlp" },
		}),
	);
	const p = planFiles(root, answers());
	assert.equal(upToDate(p), false);
	assert.equal(
		summary(p, { tiers: "current" }),
		[
			`Ready to write in ${root}`,
			"",
			"  orca.config.json    changed, commit this",
			"    triageModel       anthropic:claude-sonnet-5-5 → anthropic:claude-fable-5-2",
		].join("\n"),
	);
	writeFiles(p);
	const c = JSON.parse(readFileSync(join(root, "orca.config.json"), "utf8"));
	assert.equal(c.harness, "model");
	assert.equal(c.$schema, undefined);
	assert.ok(upToDate(planFiles(root, answers())));
});

test("unchecked values are marked in the summary", () => {
	const s = summary(planFiles(gitRepo(), answers()), {
		tiers: "Anthropic preset",
		unchecked: true,
	});
	assert.match(s, /triageModel {7}anthropic:claude-fable-5-2 \(not checked\)/);
	assert.match(s, /tiers {13}Anthropic preset \(not checked\)/);
});

test("a tracked .env is detected", () => {
	const root = gitRepo();
	assert.equal(envTracked(root), false);
	writeFileSync(join(root, E), "X=1\n");
	execFileSync("git", ["add", "-f", E], { cwd: root });
	assert.equal(envTracked(root), true);
});

test("a failed rename leaves no temp file, and .env is renamed last", () => {
	const root = gitRepo();
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	mkdirSync(join(root, "orca.config.json/x"), { recursive: true });
	assert.throws(() => writeFiles(p));
	assert.deepEqual(readdirSync(root).sort(), [
		".git",
		".gitignore",
		"orca.config.json",
	]);
	const leftovers = spawnSync("grep", ["-rl", "sk-1", root], {
		encoding: "utf8",
	}).stdout;
	assert.equal(leftovers, "", "a temp file still holds the key");
});

test("an existing .env that is not ignored gets its .gitignore line and mode 600 even when no line changes", () => {
	const root = gitRepo();
	writeFiles(planFiles(root, answers()));
	writeFileSync(join(root, E), "FOO=1\n", { mode: 0o644 });
	const p = planFiles(root, answers());
	assert.equal(upToDate(p), false);
	assert.match(summary(p, { tiers: "x" }), /\.gitignore {10}adds fixture\.env/);
	writeFiles(p);
	assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "fixture.env\n");
	assert.equal(readFileSync(join(root, E), "utf8"), "FOO=1\n");
	assert.equal(statSync(join(root, E)).mode & 0o777, 0o600);
	assert.ok(upToDate(planFiles(root, answers())));
});

test("a symlinked .env or orca.config.json is refused, naming the keys and the link target", () => {
	const root = gitRepo();
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "init-out-")));
	writeFileSync(join(outside, "env"), "FOO=1\n");
	symlinkSync(join(outside, "env"), join(root, E));
	assert.throws(
		() => planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } })),
		{
			message: `failed  fixture.env is a symlink, so orca init won't write through it.\nWriting through a link could change a file outside this repo.\nAdd ANTHROPIC_API_KEY to ${join(outside, "env")} yourself, or replace the link with a file.`,
		},
	);
	assert.doesNotThrow(() => planFiles(root, answers()));

	const other = gitRepo();
	writeFileSync(join(outside, "config.json"), "{}");
	symlinkSync(join(outside, "config.json"), join(other, "orca.config.json"));
	assert.throws(() => planFiles(other, answers()), {
		message: `failed  orca.config.json is a symlink, so orca init won't write through it.\nWriting through a link could change a file outside this repo.\nAdd the config to ${join(outside, "config.json")} yourself, or replace the link with a file.`,
	});
	assert.equal(readFileSync(join(outside, "env"), "utf8"), "FOO=1\n");
});

test(".env updates the last of duplicate keys, keeps CRLF, and counts a quoted equal value as unchanged", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(
		join(root, E),
		'A=1\r\nOPENAI_API_KEY="first"\r\nOPENAI_API_KEY=old\r\nOPENAI_BASE_URL="http://x/v1"\r\n',
		{ mode: 0o600 },
	);
	const same = planFiles(
		root,
		answers({ env: { OPENAI_BASE_URL: "http://x/v1" } }),
	);
	assert.equal(same.env, undefined);
	const p = planFiles(root, answers({ env: { OPENAI_API_KEY: "sk-new" } }));
	assert.deepEqual(p.env?.changes, ["updates OPENAI_API_KEY"]);
	writeFiles(p);
	assert.equal(
		readFileSync(join(root, E), "utf8"),
		'A=1\r\nOPENAI_API_KEY="first"\r\nOPENAI_API_KEY=sk-new\r\nOPENAI_BASE_URL="http://x/v1"\r\n',
	);
});

test("the summary shows a base URL without its credentials or query", () => {
	const s = summary(
		planFiles(gitRepo(), answers({ providers: ["openai-compatible"] })),
		{
			tiers: "custom",
			baseUrl: "http://me:hunter2@localhost:11434/v1?token=t0k",
		},
	);
	assert.match(s, /openai-compatible \(http:\/\/localhost:11434\/v1\)\n/);
	assert.doesNotMatch(s, /hunter2|t0k/);
});

test("the diff lists removed keys as (none)", () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({
			providers: ["anthropic"],
			triageModel: "anthropic:claude-fable-5-2",
			tiers,
			tracing: { enabled: true, exporter: "file", file: "t.jsonl" },
		}),
	);
	assert.match(
		summary(planFiles(root, answers({ tracing: { enabled: false } })), {
			tiers: "current",
		}),
		/ {4}tracing\.enabled {3}true → false\n {4}tracing\.exporter {2}file → \(none\)\n {4}tracing\.file {6}t\.jsonl → \(none\)$/,
	);
});

test("isGitRepo is true inside a repository and false elsewhere", () => {
	assert.equal(isGitRepo(gitRepo()), true);
	const plain = realpathSync(mkdtempSync(join(tmpdir(), "init-plain-")));
	assert.equal(isGitRepo(plain), false);
	assert.equal(isGitRepo(join(plain, "missing")), false);
});

test("a local server without a key gets the OPENAI_API_KEY=local placeholder in a new .env", () => {
	const root = gitRepo();
	const p = planFiles(
		root,
		answers({ providers: ["openai-compatible"], localKey: true }),
	);
	assert.match(
		summary(p, { tiers: "custom" }),
		/\n {2}fixture\.env {9}adds OPENAI_API_KEY=local \(a placeholder: the OpenAI client needs a key, your local server ignores it\)\n/,
	);
	writeFiles(p);
	assert.equal(readFileSync(join(root, E), "utf8"), "OPENAI_API_KEY=local\n");
});

test("an unchanged symlinked orca.config.json is left as the link", () => {
	const root = gitRepo();
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "init-out-")));
	writeFileSync(join(root, "seed"), "");
	writeFiles(planFiles(root, answers()));
	const target = join(outside, "config.json");
	writeFileSync(target, readFileSync(join(root, "orca.config.json")));
	rmSync(join(root, "orca.config.json"));
	symlinkSync(target, join(root, "orca.config.json"));
	writeFiles(planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } })));
	assert.ok(lstatSync(join(root, "orca.config.json")).isSymbolicLink());
});

test("a trailing comment on an unquoted .env value is not a change, and stays", () => {
	const root = gitRepo();
	writeFileSync(join(root, E), "ANTHROPIC_API_KEY=sk-1 # work key\n", {
		mode: 0o600,
	});
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	assert.equal(p.env, undefined);
});

test("a loose .env mode with no line change is fixed in place, without a rewrite", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), "FOO=1\n", { mode: 0o644 });
	const ino = statSync(join(root, E)).ino;
	writeFiles(planFiles(root, answers()));
	assert.equal(statSync(join(root, E)).ino, ino);
	assert.equal(statSync(join(root, E)).mode & 0o777, 0o600);
});

test("the file exporter's trace path goes into .gitignore with .env, skipping what is ignored", () => {
	const root = gitRepo();
	const p = planFiles(
		root,
		answers({
			env: { ANTHROPIC_API_KEY: "sk-1" },
			tracing: { enabled: true, exporter: "file", file: ".orca/traces.jsonl" },
		}),
	);
	assert.match(
		summary(p, { tiers: "x" }),
		/\n {2}\.gitignore {10}adds fixture\.env, \.orca\/traces\.jsonl, other lines unchanged$/,
	);
	writeFiles(p);
	assert.equal(
		readFileSync(join(root, ".gitignore"), "utf8"),
		"fixture.env\n.orca/traces.jsonl\n",
	);
	const again = planFiles(
		root,
		answers({ tracing: { enabled: true, exporter: "file" } }),
	);
	assert.equal(again.gitignore, undefined);
});

test("an empty OPENAI_API_KEY= line counts as missing and gets the placeholder", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), ".env\n");
	writeFileSync(join(root, ".env"), "A=1\nOPENAI_API_KEY=\nB=2\n", {
		mode: 0o600,
	});
	const p = planFiles(
		root,
		answers({ providers: ["openai-compatible"], localKey: true }),
	);
	writeFiles(p);
	assert.equal(
		readFileSync(join(root, ".env"), "utf8"),
		"A=1\nOPENAI_API_KEY=local\nB=2\n",
	);
});

test("the env file is .env unless a caller names another", () => {
	assert.equal(ENV_FILE, ".env");
});

test("an absolute trace path is ignored relative to the root, and one outside the repo is skipped", () => {
	const root = gitRepo();
	const inside = answers({
		tracing: { enabled: true, exporter: "file", file: join(root, "t/x.jsonl") },
	});
	writeFiles(planFiles(root, inside));
	assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "t/x.jsonl\n");
	assert.equal(planFiles(root, inside).gitignore, undefined);
	const outside = answers({
		tracing: { enabled: true, exporter: "file", file: "../elsewhere.jsonl" },
	});
	assert.equal(planFiles(root, outside).gitignore, undefined);
});

test("a tracked trace file counts as ignored by its pattern, and the summary warns that it is tracked", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "t.jsonl\n");
	writeFileSync(join(root, "t.jsonl"), "");
	execFileSync("git", ["add", "-f", "t.jsonl"], { cwd: root });
	const p = planFiles(
		root,
		answers({ tracing: { enabled: true, exporter: "file", file: "t.jsonl" } }),
	);
	assert.equal(p.gitignore, undefined);
	assert.match(
		summary(p, { tiers: "x" }),
		/\nwarning {2}t\.jsonl is tracked by git, so \.gitignore doesn't keep traces out of commits\. Untrack it with git rm --cached t\.jsonl\.$/,
	);
});

test("a quoted .env value with a trailing comment is not a change", () => {
	const root = gitRepo();
	writeFileSync(join(root, ".gitignore"), "fixture.env\n");
	writeFileSync(join(root, E), 'ANTHROPIC_API_KEY="sk-1" # work key\n', {
		mode: 0o600,
	});
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	assert.equal(p.env, undefined);
});
