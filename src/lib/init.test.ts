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
import { dirname, join } from "node:path";
import { test } from "node:test";
import { userEnvPath } from "./config";
import {
	type Answers,
	isGitRepo,
	planFiles as planFilesAt,
	summary,
	upToDate,
	writeFiles,
} from "./init";

// Each repo gets its own temp home next to it, so no test touches the real ~/.orca/.env.
const homeOf = (root: string) => `${root}-home`;
const envAt = (root: string) => userEnvPath(homeOf(root));
const writeEnv = (root: string, text: string, mode = 0o600) => {
	mkdirSync(dirname(envAt(root)), { recursive: true, mode: 0o700 });
	writeFileSync(envAt(root), text, { mode });
};
const planFiles = (root: string, a: Answers, replace = false) =>
	planFilesAt(root, a, replace, envAt(root));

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
	triageModel: "anthropic:claude-sonnet-5-5",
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
			"    triageModel       anthropic:claude-sonnet-5-5",
			"    tiers             Anthropic preset",
			"    tracing           off",
			"",
			"  ~/.orca/.env        adds ANTHROPIC_API_KEY",
			"                      file mode 600, outside the repo",
		].join("\n"),
	);
	assert.deepEqual(writeFiles(p), [
		"ok  Wrote orca.config.json",
		"ok  Wrote ~/.orca/.env (mode 600)",
	]);
	const config = JSON.parse(
		readFileSync(join(root, "orca.config.json"), "utf8"),
	);
	assert.equal(config.triageModel, "anthropic:claude-sonnet-5-5");
	assert.match(config.$schema, /orca-config-1\.json$/);
	assert.deepEqual(readdirSync(root).sort(), [".git", "orca.config.json"]);
	assert.equal(statSync(dirname(envAt(root))).mode & 0o777, 0o700);
	assert.equal(statSync(envAt(root)).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(dirname(envAt(root))), [".env"]);
});

test("~/.orca/.env keeps every line it doesn't own, updates its own in place, and gets mode 600", () => {
	const root = gitRepo();
	writeEnv(
		root,
		"# mine\nVITE_CONVEX_URL=http://127.0.0.1:3210\nexport OPENAI_API_KEY=old\nFOO=bar",
		0o644,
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
		/providers {9}openai-compatible \(http:\/\/localhost:11434\/v1\)\n[\s\S]*~\/\.orca\/\.env {8}updates OPENAI_API_KEY, adds OPENAI_BASE_URL, other lines unchanged\n {22}file mode 600, outside the repo/,
	);
	assert.ok(!summary(p, { tiers: "custom" }).includes("sk-new"));
	writeFiles(p);
	assert.equal(
		readFileSync(envAt(root), "utf8"),
		"# mine\nVITE_CONVEX_URL=http://127.0.0.1:3210\nexport OPENAI_API_KEY=sk-new\nFOO=bar\nOPENAI_BASE_URL=http://localhost:11434/v1\n",
	);
	assert.equal(statSync(envAt(root)).mode & 0o777, 0o600);
});

test("an existing config shows only the changed keys and keeps keys init doesn't set", () => {
	const root = gitRepo();
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({
			providers: ["anthropic"],
			triageModel: "anthropic:claude-fable-5-2",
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
			"    triageModel       anthropic:claude-fable-5-2 → anthropic:claude-sonnet-5-5",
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
	assert.match(s, /triageModel {7}anthropic:claude-sonnet-5-5 \(not checked\)/);
	assert.match(s, /tiers {13}Anthropic preset \(not checked\)/);
});

test("a failed rename leaves no temp file, and ~/.orca/.env is renamed last", () => {
	const root = gitRepo();
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	mkdirSync(join(root, "orca.config.json/x"), { recursive: true });
	assert.throws(() => writeFiles(p));
	assert.deepEqual(readdirSync(root).sort(), [".git", "orca.config.json"]);
	assert.deepEqual(readdirSync(dirname(envAt(root))), []);
	const leftovers = spawnSync("grep", ["-rl", "sk-1", root, homeOf(root)], {
		encoding: "utf8",
	}).stdout;
	assert.equal(leftovers, "", "a temp file still holds the key");
});

test("a ~/.orca that can't be created leaves no temp folder in .git", () => {
	const root = gitRepo();
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	writeFileSync(homeOf(root), "");
	assert.throws(() => writeFiles(p));
	assert.deepEqual(
		readdirSync(join(root, ".git")).filter((f) => f.startsWith("orca-init-")),
		[],
	);
	assert.deepEqual(readdirSync(root), [".git"]);
});

test("an existing ~/.orca/.env gets mode 600 even when no line changes, and the repo gets no .gitignore", () => {
	const root = gitRepo();
	writeFiles(planFiles(root, answers()));
	writeEnv(root, "FOO=1\n", 0o644);
	const p = planFiles(root, answers());
	assert.equal(upToDate(p), false);
	assert.equal(p.gitignore, undefined);
	writeFiles(p);
	assert.equal(readFileSync(envAt(root), "utf8"), "FOO=1\n");
	assert.equal(statSync(envAt(root)).mode & 0o777, 0o600);
	assert.ok(upToDate(planFiles(root, answers())));
});

test("a symlinked ~/.orca/.env or orca.config.json is refused, naming the keys and the link target", () => {
	const root = gitRepo();
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "init-out-")));
	writeFileSync(join(outside, "env"), "FOO=1\n");
	mkdirSync(dirname(envAt(root)), { recursive: true });
	symlinkSync(join(outside, "env"), envAt(root));
	assert.throws(
		() => planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } })),
		{
			message: `failed  ~/.orca/.env is a symlink, so orca init won't write through it.\nWriting through a link could change a file somewhere else.\nAdd ANTHROPIC_API_KEY to ${join(outside, "env")} yourself, or replace the link with a file.`,
		},
	);
	assert.doesNotThrow(() => planFiles(root, answers()));

	const other = gitRepo();
	writeFileSync(join(outside, "config.json"), "{}");
	symlinkSync(join(outside, "config.json"), join(other, "orca.config.json"));
	assert.throws(() => planFiles(other, answers()), {
		message: `failed  orca.config.json is a symlink, so orca init won't write through it.\nWriting through a link could change a file somewhere else.\nAdd the config to ${join(outside, "config.json")} yourself, or replace the link with a file.`,
	});
	assert.equal(readFileSync(join(outside, "env"), "utf8"), "FOO=1\n");
});

test("~/.orca/.env updates the last of duplicate keys, keeps CRLF, and counts a quoted equal value as unchanged", () => {
	const root = gitRepo();
	writeEnv(
		root,
		'A=1\r\nOPENAI_API_KEY="first"\r\nOPENAI_API_KEY=old\r\nOPENAI_BASE_URL="http://x/v1"\r\n',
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
		readFileSync(envAt(root), "utf8"),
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

test("a local server without a key gets the OPENAI_API_KEY=local placeholder in a new ~/.orca/.env", () => {
	const root = gitRepo();
	const p = planFiles(
		root,
		answers({ providers: ["openai-compatible"], localKey: true }),
	);
	assert.match(
		summary(p, { tiers: "custom" }),
		/\n {2}~\/\.orca\/\.env {8}adds OPENAI_API_KEY=local \(a placeholder: the OpenAI client needs a key, your local server ignores it\)\n/,
	);
	writeFiles(p);
	assert.equal(readFileSync(envAt(root), "utf8"), "OPENAI_API_KEY=local\n");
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

test("a trailing comment on an unquoted ~/.orca/.env value is not a change, and stays", () => {
	const root = gitRepo();
	writeEnv(root, "ANTHROPIC_API_KEY=sk-1 # work key\n");
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	assert.equal(p.env, undefined);
});

test("a loose ~/.orca/.env mode with no line change is fixed in place, without a rewrite", () => {
	const root = gitRepo();
	writeEnv(root, "FOO=1\n", 0o644);
	const ino = statSync(envAt(root)).ino;
	writeFiles(planFiles(root, answers()));
	assert.equal(statSync(envAt(root)).ino, ino);
	assert.equal(statSync(envAt(root)).mode & 0o777, 0o600);
});

test("the file exporter's trace path goes into .gitignore, skipping what is ignored", () => {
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
		/\n {2}\.gitignore {10}adds \.orca\/traces\.jsonl, other lines unchanged$/,
	);
	writeFiles(p);
	assert.equal(
		readFileSync(join(root, ".gitignore"), "utf8"),
		".orca/traces.jsonl\n",
	);
	const again = planFiles(
		root,
		answers({ tracing: { enabled: true, exporter: "file" } }),
	);
	assert.equal(again.gitignore, undefined);
});

test("an empty OPENAI_API_KEY= line counts as missing and gets the placeholder", () => {
	const root = gitRepo();
	writeEnv(root, "A=1\nOPENAI_API_KEY=\nB=2\n");
	const p = planFiles(
		root,
		answers({ providers: ["openai-compatible"], localKey: true }),
	);
	writeFiles(p);
	assert.equal(
		readFileSync(envAt(root), "utf8"),
		"A=1\nOPENAI_API_KEY=local\nB=2\n",
	);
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

test("a quoted ~/.orca/.env value with a trailing comment is not a change", () => {
	const root = gitRepo();
	writeEnv(root, 'ANTHROPIC_API_KEY="sk-1" # work key\n');
	const p = planFiles(root, answers({ env: { ANTHROPIC_API_KEY: "sk-1" } }));
	assert.equal(p.env, undefined);
});
