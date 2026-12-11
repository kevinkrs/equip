import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { shown } from "./check";
import { CONFIG_FILE, type TeamConfig, USER_ENV } from "./config";
import { NAME } from "./name";

export type Tiers<T = string> = {
	light: T;
	standard: T;
	strong: T;
	frontier: T;
};
export type Answers = {
	providers: NonNullable<TeamConfig["providers"]>;
	triageModel: string;
	tiers: Tiers;
	tracing: { enabled: boolean; exporter?: "otlp" | "file"; file?: string };
	// The ~/.equip/.env lines this run sets: typed keys, a base URL, a personal OTLP endpoint.
	env: Record<string, string>;
	// The OpenAI client needs some key; a local server without one gets OPENAI_API_KEY=local, unless ~/.equip/.env has a key.
	localKey?: boolean;
};

const SCHEMA_URL =
	"https://raw.githubusercontent.com/kevinkrs/equip/main/schema/equip-config-1.json";

const git = (cwd: string, ...args: string[]) => {
	try {
		execFileSync("git", args, { cwd, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};
export const isGitRepo = (dir: string) =>
	git(dir, "rev-parse", "--is-inside-work-tree");

const read = (path: string) =>
	existsSync(path) ? readFileSync(path, "utf8") : undefined;

// Leaf values by dotted path, a list as one comma-separated value, so a diff names e.g. tiers.strong.
function flatten(o: unknown, prefix = ""): Record<string, string> {
	if (o === null || typeof o !== "object" || Array.isArray(o))
		return { [prefix]: Array.isArray(o) ? o.join(", ") : String(o) };
	return Object.assign(
		{},
		...Object.entries(o).map(([k, v]) =>
			flatten(v, prefix ? `${prefix}.${k}` : k),
		),
	);
}

const quote = (v: string) => (/[\s#"'\\]/.test(v) ? JSON.stringify(v) : v);

// Sets each key on its own line, in place if the file has it; every other line stays as it is.
// dotenv and Bun read the last of duplicate keys, so that is the line updated; the file keeps its line ending.
function updateEnv(
	text: string,
	set: Record<string, string>,
	localKey = false,
) {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
	const changes: string[] = [];
	const keys: string[] = [];
	const at = (k: string) => {
		const re = new RegExp(`^(\\s*(?:export\\s+)?)${k}\\s*=(.*)$`);
		const i = lines.map((l) => re.test(l)).lastIndexOf(true);
		const m = lines[i]?.match(re);
		// The value as dotenv reads it: trimmed, without surrounding quotes, and without a trailing comment.
		const raw = m?.[2].trim();
		const value =
			raw?.match(/^(["'])(.*?)\1(?:\s+#.*)?$/)?.[2] ??
			raw?.replace(/\s+#.*$/, "");
		return { i, prefix: m?.[1] ?? "", value };
	};
	for (const [k, v] of Object.entries(set)) {
		const { i, prefix, value } = at(k);
		if (i === -1) {
			lines.push(`${k}=${quote(v)}`);
			changes.push(`adds ${k}`);
			keys.push(k);
		} else if (value !== v) {
			lines[i] = `${prefix}${k}=${quote(v)}`;
			changes.push(`updates ${k}`);
			keys.push(k);
		}
	}
	// An empty value, as copied from .env.example, counts as missing.
	const key = at("OPENAI_API_KEY");
	if (localKey && !key.value) {
		if (key.i === -1) lines.push("OPENAI_API_KEY=local");
		else lines[key.i] = `${key.prefix}OPENAI_API_KEY=local`;
		keys.push("OPENAI_API_KEY");
		changes.push(
			"adds OPENAI_API_KEY=local (a placeholder: the OpenAI client needs a key, your local server ignores it)",
		);
	}
	return { text: `${lines.join(eol)}${eol}`, changes, keys };
}

export type Plan = ReturnType<typeof planFiles>;

// What init refuses to do; its message is the copy to print.
export class Refusal extends Error {}

const isLink = (path: string) =>
	!!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
// A link could point anywhere, so init never writes through one.
function refuseLink(path: string, name: string, what: string) {
	if (!isLink(path)) return;
	throw new Refusal(
		[
			`failed  ${name} is a symlink, so ${NAME} init won't write through it.`,
			"Writing through a link could change a file somewhere else.",
			`Add ${what} to ${readlinkSync(path)} yourself, or replace the link with a file.`,
		].join("\n"),
	);
}

// Everything init would write, in memory; nothing touches the disk until writeFiles.
// replace: the current equip.config.json could not be read, and --force replaces it.
export function planFiles(
	root: string,
	a: Answers,
	replace: boolean,
	envPath: string,
) {
	const configPath = join(root, CONFIG_FILE);
	if (replace && statSync(configPath, { throwIfNoEntry: false })?.isDirectory())
		throw new Refusal(
			`failed  ${CONFIG_FILE} is a directory, so ${NAME} init won't replace it.\nMove it away, then run ${NAME} init again.`,
		);
	// A file --force replaces is never read: it may be unreadable.
	const existed = existsSync(configPath);
	const before = replace ? undefined : read(configPath);
	const old: TeamConfig | undefined =
		before === undefined ? undefined : JSON.parse(before);
	const config = {
		...(old ?? { $schema: SCHEMA_URL }),
		providers: a.providers,
		triageModel: a.triageModel,
		tiers: a.tiers,
		tracing: a.tracing,
	};
	const was = flatten(old ?? {});
	const now = flatten(config);
	const diff = [...new Set([...Object.keys(now), ...Object.keys(was)])]
		.filter((k) => was[k] !== now[k])
		.map((k) => [k, was[k], now[k]] as const);

	const envBefore = read(envPath);
	const env = updateEnv(envBefore ?? "", a.env, a.localKey);
	// An existing ~/.equip/.env with a looser mode is rewritten too, so it ends at 600.
	const loose =
		envBefore !== undefined &&
		!isLink(envPath) &&
		(statSync(envPath).mode & 0o777) !== 0o600;
	const write = old === undefined || diff.length > 0;
	if (write) refuseLink(configPath, CONFIG_FILE, "the config");
	if (env.keys.length) refuseLink(envPath, USER_ENV, env.keys.join(", "));
	// A trace path is read relative to the root; one outside the repo is not git's to ignore.
	const path =
		a.tracing.enabled &&
		a.tracing.exporter === "file" &&
		relative(root, resolve(root, a.tracing.file ?? `.${NAME}/traces.jsonl`));
	const trace =
		path && !isAbsolute(path) && path.split(sep)[0] !== ".." ? path : undefined;
	// A trace file the file exporter writes, unless git already ignores it.
	const ignore = [trace].filter(
		// --no-index: git skips a tracked file's patterns otherwise, so it would be added every run.
		(f): f is string =>
			!!f && !git(root, "check-ignore", "-q", "--no-index", f),
	);
	const gitignorePath = join(root, ".gitignore");
	const gitignoreBefore = read(gitignorePath);
	return {
		root,
		traceTracked:
			trace && git(root, "ls-files", "--error-unmatch", trace)
				? trace
				: undefined,
		config: {
			path: configPath,
			exists: existed,
			replaced: replace && existed,
			write,
			value: config,
			text: `${JSON.stringify(config, null, 2)}\n`,
			diff,
		},
		env:
			env.changes.length || loose
				? { path: envPath, exists: envBefore !== undefined, ...env }
				: undefined,
		gitignore: ignore.length
			? {
					path: gitignorePath,
					exists: gitignoreBefore !== undefined,
					adds: ignore,
					text: `${gitignoreBefore?.replace(/\n?$/, "\n") ?? ""}${ignore.map((f) => `${f}\n`).join("")}`,
				}
			: undefined,
	};
}

export const upToDate = (p: Plan) =>
	p.config.exists && !p.config.diff.length && !p.env && !p.gitignore;

const row = (k: string, v: string) => `    ${k.padEnd(18)}${v}`;
const file = (name: string, v: string) => `  ${name.padEnd(20)}${v}`;

export function summary(
	p: Plan,
	o: { baseUrl?: string; tiers: string; unchecked?: boolean },
) {
	const mark = o.unchecked ? " (not checked)" : "";
	const c = p.config.value;
	const t = c.tracing;
	const out = [`Ready to write in ${p.root}`, ""];
	if (!p.config.exists || p.config.replaced)
		out.push(
			file(
				CONFIG_FILE,
				p.config.replaced
					? "replaced (the old file could not be read)"
					: "new, commit this",
			),
			row(
				"providers",
				c.providers
					.map((x) =>
						x === "openai-compatible" && o.baseUrl
							? `${x} (${shown(o.baseUrl) ?? "the base URL"})`
							: x,
					)
					.join(", ") + mark,
			),
			row("triageModel", c.triageModel + mark),
			row("tiers", o.tiers + mark),
			row(
				"tracing",
				!t.enabled
					? "off"
					: t.exporter === "file"
						? `file (${t.file})`
						: "otlp",
			),
		);
	else if (p.config.diff.length)
		out.push(
			file(CONFIG_FILE, "changed, commit this"),
			...p.config.diff.map(([k, from, to]) =>
				row(
					k,
					`${from ?? "(none)"} → ${to ?? "(none)"}${k.startsWith("tracing.") ? "" : mark}`,
				),
			),
		);
	else out.push(file(CONFIG_FILE, "unchanged"));
	if (p.env)
		out.push(
			"",
			...(p.env.changes.length
				? [
						file(
							USER_ENV,
							`${p.env.changes.join(", ")}${p.env.exists ? ", other lines unchanged" : ""}`,
						),
						file("", "file mode 600, outside the repo"),
					]
				: [file(USER_ENV, "sets file mode 600, other lines unchanged")]),
		);
	if (p.gitignore)
		out.push(
			"",
			file(
				".gitignore",
				`adds ${p.gitignore.adds.join(", ")}, other lines unchanged`,
			),
		);
	if (p.traceTracked)
		out.push(
			"",
			`warning  ${p.traceTracked} is tracked by git, so .gitignore doesn't keep traces out of commits. Untrack it with git rm --cached ${p.traceTracked}.`,
		);
	return out.join("\n");
}

// Each file goes through a temp folder on its own filesystem: the repo's files through one in the git directory,
// which is never committed, and ~/.equip/.env through one next to it, as home may be on another filesystem.
// ~/.equip/.env is last, so a failure before its rename never leaves a key elsewhere; every temp folder is removed.
// An unchanged config is not rewritten, and a ~/.equip/.env that only needs its mode is chmod-ed in place.
export function writeFiles(p: Plan) {
	if (p.env && !p.env.keys.length) chmodSync(p.env.path, 0o600);
	const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
		cwd: p.root,
		encoding: "utf8",
	}).trim();
	const temps: string[] = [];
	const temp = (near: string) => {
		const dir = mkdtempSync(join(near, "equip-init-"));
		temps.push(dir);
		return dir;
	};
	try {
		const repo = temp(gitDir);
		const env = p.env?.keys.length ? p.env : undefined;
		if (env) mkdirSync(dirname(env.path), { recursive: true, mode: 0o700 });
		const files = [
			p.gitignore && {
				...p.gitignore,
				name: ".gitignore",
				temp: join(repo, "gitignore"),
				mode: 0o644,
			},
			p.config.write && {
				...p.config,
				name: CONFIG_FILE,
				temp: join(repo, CONFIG_FILE),
				mode: 0o644,
			},
			env && {
				...env,
				name: USER_ENV,
				temp: join(temp(dirname(env.path)), "env"),
				mode: 0o600,
			},
		].filter((f) => !!f);
		for (const f of files) writeFileSync(f.temp, f.text, { mode: f.mode });
		return files.map((f) => {
			renameSync(f.temp, f.path);
			if (f.mode === 0o600) chmodSync(f.path, 0o600);
			return `ok  ${f.exists ? "Updated" : "Wrote"} ${f.name}${f.mode === 0o600 ? " (mode 600)" : ""}`;
		});
	} finally {
		for (const dir of temps) rmSync(dir, { recursive: true, force: true });
	}
}
