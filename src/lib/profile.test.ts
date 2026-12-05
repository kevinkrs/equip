import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildProfile,
	loadProfile,
	PROFILE_PATH,
	profileText,
} from "./profile";

// An inherited GIT_DIR (as under `git rebase --exec`) would point every git call here at the outer repository.
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"])
	delete process.env[k];

function repo(files: Record<string, string>, git = true) {
	const root = mkdtempSync(join(tmpdir(), "profile-"));
	for (const [path, body] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), body);
	}
	if (git) {
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["add", "."], { cwd: root });
	}
	return root;
}

const project = {
	"package.json": JSON.stringify({
		name: "shop",
		packageManager: "pnpm@9.0.0",
		scripts: { dev: "vite", test: "vitest", lint: "biome lint" },
		dependencies: { react: "19" },
		devDependencies: { vitest: "3" },
	}),
	"AGENTS.md": "rules",
	"src/routes/cart.tsx": "",
	"src/routes/cart.test.tsx": "",
	"src/lib/money.ts": "",
	"convex/orders.ts": "",
	"node_modules/x/index.js": "",
};

test("the profile names stack, areas, tests and agent docs", () => {
	const p = buildProfile(repo(project));
	assert.equal(p.name, "shop");
	assert.equal(p.packageManager, "pnpm");
	assert.deepEqual(p.manifests, ["package.json"]);
	assert.deepEqual(p.dependencies, ["react", "vitest"]);
	assert.deepEqual(p.tests, {
		files: 1,
		commands: { test: "vitest", lint: "biome lint" },
	});
	assert.deepEqual(p.agentDocs, ["AGENTS.md"]);
	assert.deepEqual(
		p.areas.find((a) => a.path === "src/routes"),
		{ path: "src/routes", files: 2, tests: 1 },
	);
	assert.ok(p.areas.some((a) => a.path === "convex"));
	assert.equal(p.files, 6);
	assert.match(profileText(p), /src\/routes: 2, 1/);
});

test("outside git, the walk skips node_modules", () => {
	const p = buildProfile(repo(project, false));
	assert.equal(p.files, 6);
});

test("the profile is stored in the repository and reused", async () => {
	const root = repo(project);
	const first = await loadProfile(root);
	writeFileSync(join(root, "src/lib/new.ts"), "");
	execFileSync("git", ["add", "."], { cwd: root });
	const second = await loadProfile(root);
	assert.equal(second.files, first.files);
	assert.ok(buildProfile(root).files > first.files);
	assert.ok(PROFILE_PATH.startsWith(".triage"));
});
