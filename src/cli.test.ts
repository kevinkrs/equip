import assert from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const repo = new URL("..", import.meta.url).pathname;
const changes = () =>
	execFileSync("git", ["status", "--porcelain"], {
		cwd: repo,
		encoding: "utf8",
	});
const before = changes();

// A fresh working directory, so the CLI reads no .env (no Convex writes) and writes no profile into this repo.
const run = (cwd: string, env: Record<string, string>, ...args: string[]) =>
	spawnSync("bun", [new URL("cli.ts", import.meta.url).pathname, ...args], {
		cwd,
		encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
	});
const cli = (...args: string[]) =>
	run(mkdtempSync(join(tmpdir(), "cli-")), {}, ...args);

after(() => assert.equal(changes(), before));

test("an unknown flag prints the usage and exits 2", () => {
	const r = cli("triage", "Fix the typo", "--bogus");
	assert.equal(r.status, 2);
	assert.match(r.stderr, /Usage:/);
});

// An unknown mock task fails before any model call, so that error shows the flag was read.
for (const out of [["--out=x.json"], ["--out", "x.json"]])
	test(`${out.join(" ")} is accepted`, () => {
		const r = cli("triage", "https://app.asana.com/0/0/9999", ...out);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /No mock Asana task/);
	});

test("ticket text starting with - is read after --", () => {
	const r = cli("triage", "--", "- https://app.asana.com/0/0/9999");
	assert.doesNotMatch(r.stderr, /Usage:/);
	assert.equal(r.status, 1);
});

test("an unparsable argument names the problem above the usage", () => {
	const r = cli("triage", "- Checkout button is grey");
	assert.equal(r.status, 2);
	assert.match(
		r.stderr,
		/^Unknown option .*\nUsage: .*triage \[--\] <ticket link or text>/,
	);
});

test("profile refuses --out", () => {
	const r = cli("profile", "--out", "x.json");
	assert.equal(r.status, 2);
	assert.match(r.stderr, /Usage:/);
});

test("profile from a subfolder writes to the git root and notes each env override once", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "packages/web"), { recursive: true });
	writeFileSync(join(root, "packages/web/index.ts"), "");
	writeFileSync(
		join(root, "orca.config.json"),
		JSON.stringify({ tiers: { strong: "anthropic:claude-opus-5-5" } }),
	);
	execFileSync("git", ["add", "."], { cwd: root });
	const r = run(
		join(root, "packages/web"),
		{ ORCA_MODEL_STRONG: "openai:o5" },
		"profile",
	);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(existsSync(join(root, ".orca/profile.json")));
	assert.match(
		r.stdout,
		new RegExp(`^Wrote ${join(root, ".orca/profile.json")}:`),
	);
	assert.ok(!existsSync(join(root, "packages/web/.orca")));
	assert.equal(
		r.stderr,
		"note  ORCA_MODEL_STRONG from your environment overrides tiers.strong in orca.config.json (openai:o5 instead of anthropic:claude-opus-5-5).\n",
	);
});

// Spawned without blocking, so the fake /v1/models server in this process can answer.
test("init --yes writes the team file at the git root, checked against a fake /v1/models", async () => {
	const ids = [
		"claude-haiku-5-5",
		"claude-sonnet-5-5",
		"claude-opus-5-5",
		"claude-fable-5-2",
	];
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "app"));
	const cli = new URL("cli.ts", import.meta.url).pathname;
	const child = spawn(
		"bun",
		[cli, "init", "--yes", "--provider", "anthropic"],
		{
			cwd: join(root, "app"),
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				ANTHROPIC_API_KEY: "sk-cli-test",
				ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			},
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => {
		stdout += d;
	});
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	const code = await new Promise((done) => child.on("close", done));
	server.close();
	assert.equal(code, 0, stderr);
	assert.equal(stderr, "");
	assert.match(
		stdout,
		/^ok {2}Key works with Anthropic \(4 models available\)\.$/m,
	);
	assert.equal(
		JSON.parse(readFileSync(join(root, "orca.config.json"), "utf8"))
			.triageModel,
		"anthropic:claude-fable-5-2",
	);
	assert.ok(existsSync(join(root, ".orca/profile.json")));
	assert.ok(!existsSync(join(root, ".env")));
});

test("Ctrl+C during init --yes stops with 130 and writes nothing", async () => {
	const server = createServer((_req, res) => {
		setTimeout(() => res.end("{}"), 3000);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	const cli = new URL("cli.ts", import.meta.url).pathname;
	const child = spawn(
		"bun",
		[cli, "init", "--yes", "--provider", "anthropic"],
		{
			cwd: root,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				ANTHROPIC_API_KEY: "sk-cli-test",
				ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			},
		},
	);
	let stderr = "";
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	setTimeout(() => child.kill("SIGINT"), 1000);
	const code = await new Promise((done) => child.on("close", done));
	server.closeAllConnections();
	server.close();
	assert.equal(code, 130);
	assert.equal(stderr, "Stopped. Nothing was written.\n");
	assert.deepEqual(readdirSync(root), [".git"]);
});

test("an unknown command prints the usage even with a broken team file", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "orca.config.json"), "{oops");
	const r = run(root, {}, "bogus");
	assert.equal(r.status, 2);
	assert.match(r.stderr, /^Usage: orca init/);
});
