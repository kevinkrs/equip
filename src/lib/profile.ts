import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { NAME } from "./name";

// The project profile: built once by scanning the repository, stored in it, and read by the triage and the executor.
// It is a plain scan, no model call, so it costs nothing and comes out the same every time.
export const PROFILE_VERSION = 1;
// The per-project folder Equip writes into the repository.
export const EQUIP_DIR = `.${NAME}`;
export const PROFILE_PATH = join(EQUIP_DIR, "profile.json");

const MANIFESTS = [
	"package.json",
	"pyproject.toml",
	"requirements.txt",
	"go.mod",
	"Cargo.toml",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"Gemfile",
	"composer.json",
	"*.csproj",
	"*.sln",
];
const AGENT_DOCS = [
	"AGENTS.md",
	"CLAUDE.md",
	".cursorrules",
	"CONTRIBUTING.md",
	"README.md",
	"ARCHITECTURE.md",
];
const TEST_FILE =
	/(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|(^|\/)(tests?|__tests__|e2e)\//;
const SKIP = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	".venv",
	"vendor",
	EQUIP_DIR,
]);
const MAX_AREAS = 40;

export type Profile = {
	version: number;
	name: string;
	files: number;
	languages: Record<string, number>;
	manifests: string[];
	packageManager?: string;
	scripts: Record<string, string>;
	dependencies: string[];
	areas: { path: string; files: number; tests: number }[];
	tests: { files: number; commands: Record<string, string> };
	agentDocs: string[];
};

// Tracked files from git, so ignored and generated files are left out; a plain walk when the folder is no git repository.
function listFiles(root: string): string[] {
	try {
		return execFileSync("git", ["ls-files"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\n")
			.filter(Boolean);
	} catch {
		const out: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir)) {
				if (SKIP.has(entry)) continue;
				const full = join(dir, entry);
				if (statSync(full).isDirectory()) walk(full);
				else out.push(relative(root, full));
			}
		};
		walk(root);
		return out;
	}
}

const glob = (pattern: string, file: string) =>
	pattern.startsWith("*") ? file.endsWith(pattern.slice(1)) : file === pattern;

export function buildProfile(root: string): Profile {
	const files = listFiles(root).filter(
		(f) => !f.split("/").some((p) => SKIP.has(p)),
	);

	const languages: Record<string, number> = {};
	for (const f of files) {
		const ext = extname(f).slice(1).toLowerCase();
		if (ext) languages[ext] = (languages[ext] ?? 0) + 1;
	}

	const top = files.filter((f) => !f.includes("/"));
	const manifests = MANIFESTS.flatMap((m) => top.filter((f) => glob(m, f)));

	// An area is a folder one or two levels deep: deep enough to name where a change lands, shallow enough to stay short.
	const areaOf = (f: string) => {
		const parts = dirname(f).split("/");
		if (parts[0] === ".") return ".";
		return parts.length > 1 &&
			["src", "app", "apps", "packages", "lib", "services"].includes(parts[0])
			? parts.slice(0, 2).join("/")
			: parts[0];
	};
	const areas = new Map<string, { files: number; tests: number }>();
	for (const f of files) {
		const a = areaOf(f);
		const entry = areas.get(a) ?? { files: 0, tests: 0 };
		entry.files++;
		if (TEST_FILE.test(f)) entry.tests++;
		areas.set(a, entry);
	}

	let pkg: {
		name?: string;
		packageManager?: string;
		scripts?: Record<string, string>;
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	} = {};
	if (existsSync(join(root, "package.json"))) {
		try {
			pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		} catch {
			// A broken package.json is the project's problem; the profile simply has no scripts then.
		}
	}
	const scripts = pkg.scripts ?? {};
	const lock = [
		["bun.lock", "bun"],
		["bun.lockb", "bun"],
		["pnpm-lock.yaml", "pnpm"],
		["yarn.lock", "yarn"],
		["package-lock.json", "npm"],
		["uv.lock", "uv"],
		["poetry.lock", "poetry"],
	].find(([f]) => top.includes(f));

	return {
		version: PROFILE_VERSION,
		name: pkg.name ?? basename(root),
		files: files.length,
		languages: Object.fromEntries(
			Object.entries(languages)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 10),
		),
		manifests,
		packageManager: pkg.packageManager?.split("@")[0] ?? lock?.[1],
		scripts,
		dependencies: Object.keys({
			...pkg.dependencies,
			...pkg.devDependencies,
		}).sort(),
		areas: [...areas]
			.map(([path, v]) => ({ path, ...v }))
			.sort((a, b) => b.files - a.files)
			.slice(0, MAX_AREAS),
		tests: {
			files: files.filter((f) => TEST_FILE.test(f)).length,
			commands: Object.fromEntries(
				Object.entries(scripts).filter(([k]) =>
					/test|e2e|spec|check|lint|typecheck/.test(k),
				),
			),
		},
		agentDocs: AGENT_DOCS.filter((d) => top.includes(d)),
	};
}

const sha256 = (bytes: string | Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

// The stored profile is reused; it is built and written into the repository the first time.
// hash is the sha256 of the file's bytes, so it matches sha256sum of .equip/profile.json in any layout.
export async function loadProfile(
	root: string,
): Promise<{ profile: Profile; hash: string }> {
	const path = join(root, PROFILE_PATH);
	if (existsSync(path)) {
		const bytes = await readFile(path);
		const stored = JSON.parse(bytes.toString("utf8")) as Profile;
		if (stored.version === PROFILE_VERSION)
			return { profile: stored, hash: sha256(bytes) };
	}
	const profile = buildProfile(root);
	return { profile, hash: sha256(await storeProfile(root, profile)) };
}

async function storeProfile(root: string, profile: Profile) {
	const json = `${JSON.stringify(profile, null, 2)}\n`;
	await mkdir(join(root, EQUIP_DIR), { recursive: true });
	// A temp file and a rename, so a stopped run never leaves half a profile.
	const tmp = join(root, `${PROFILE_PATH}.${process.pid}.tmp`);
	await writeFile(tmp, json);
	await rename(tmp, join(root, PROFILE_PATH));
	return json;
}

export async function writeProfile(root: string): Promise<Profile> {
	const profile = buildProfile(root);
	await storeProfile(root, profile);
	return profile;
}

// What the model reads: short, so a large repository does not make the triage expensive.
export function profileText(p: Profile): string {
	const list = (o: Record<string, string | number>) =>
		Object.entries(o)
			.map(([k, v]) => `${k} (${v})`)
			.join(", ") || "none";
	return [
		`Project: ${p.name}, ${p.files} tracked files.`,
		`Languages by file count: ${list(p.languages)}.`,
		`Manifests: ${p.manifests.join(", ") || "none"}${p.packageManager ? `; package manager ${p.packageManager}` : ""}.`,
		p.dependencies.length
			? `Dependencies: ${p.dependencies.slice(0, 60).join(", ")}.`
			: "",
		`Tests: ${p.tests.files} test files; commands: ${list(p.tests.commands)}.`,
		`Agent and contributor docs: ${p.agentDocs.join(", ") || "none"}.`,
		"Areas (folder: files, of which tests):",
		...p.areas.map((a) => `- ${a.path}: ${a.files}, ${a.tests}`),
	]
		.filter(Boolean)
		.join("\n");
}
