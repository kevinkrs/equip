import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { json as readJson } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { handoffOf } from "#/executor/handoff";
import { repoRoot } from "./config";
import { listSetups, readSetup } from "./home";

// Where `vite build` with SPA mode writes the client and its shell page; the bundle in dist/cli sits two levels deep too.
export const distOf = (moduleUrl: string) =>
	fileURLToPath(new URL("../../dist/client", moduleUrl));
export const DIST = distOf(import.meta.url);
const SHELL = "_shell.html";
// Browsers refuse a module script without a JavaScript type, so the build's file types are named.
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".txt": "text/plain; charset=utf-8",
};

// In a clone, a git pull updates the source but not dist/: a build older than any UI source file is stale.
// A package install has no src/, so it never warns.
export function staleBuild(dist: string) {
	const src = resolve(dist, "../../src");
	if (!existsSync(join(src, "cli.ts"))) return false;
	const built = statSync(join(dist, SHELL)).mtimeMs;
	return ["routes", "components", "styles.css"].some((entry) => {
		const path = join(src, entry);
		if (!existsSync(path)) return false;
		const files = statSync(path).isDirectory()
			? readdirSync(path, { recursive: true }).map((f) => join(path, String(f)))
			: [path];
		return files.some(
			(f) => (statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0) > built,
		);
	});
}

type Options = { repo: string; home?: string; port?: number; dist?: string };

const isFile = (path: string) => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

// One request handler holds every guard: the server can hand off setups, so only this machine's pages may talk to it.
function handler({ repo, home, dist = DIST }: Options) {
	const name = basename(resolve(repo));
	return async (req: IncomingMessage, res: ServerResponse, port: number) => {
		const send = (status: number, body: string, type = TYPES[".txt"]) =>
			res.writeHead(status, { "Content-Type": type }).end(body);
		const json = (value: unknown) =>
			send(200, JSON.stringify(value), TYPES[".json"]);
		const own = [`127.0.0.1:${port}`, `localhost:${port}`];
		// A Host check blocks DNS rebinding: another site's name pointed at 127.0.0.1.
		if (!own.includes(req.headers.host ?? "")) return send(403, "Forbidden");
		if (
			req.method === "POST" &&
			!own.map((h) => `http://${h}`).includes(req.headers.origin ?? "")
		)
			return send(403, "Forbidden");
		const { pathname } = new URL(req.url ?? "/", `http://${own[0]}`);
		if (req.method === "GET" && pathname === "/api/setups")
			return json({ repo: name, setups: listSetups(repo, home) });
		if (req.method === "GET" && pathname.startsWith("/api/setups/")) {
			let id = "";
			try {
				id = decodeURIComponent(pathname.slice("/api/setups/".length));
			} catch {}
			const setup = id ? readSetup(id, repo, home) : undefined;
			return setup ? json(setup) : send(404, "Not found");
		}
		if (req.method === "POST" && pathname === "/api/handoff") {
			let body: unknown;
			try {
				body = await readJson(req);
			} catch {
				return send(400, "Bad request");
			}
			return json(handoffOf(body));
		}
		if (req.method !== "GET") return send(404, "Not found");
		// pathname is not decoded, so an encoded "/" can't climb out of dist; the check catches anything else.
		const asked = resolve(dist, `.${pathname}`);
		const path =
			asked.startsWith(dist + sep) && isFile(asked) ? asked : join(dist, SHELL);
		createReadStream(path)
			.on("open", () =>
				res.writeHead(200, {
					"Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
				}),
			)
			.on("error", () =>
				res.headersSent ? res.destroy() : send(404, "Not found"),
			)
			.pipe(res);
	};
}

// 4600 or the next free port: a second repo gets its own server. Not 4317/4318, the OTLP ports tracing may use.
// A port the user picked is used or refused, never swapped for another.
export async function startUi(options: Options) {
	const handle = handler(options);
	const first = options.port ?? 4600;
	const last = options.port === undefined ? first + 19 : first;
	for (let port = first; port <= last; port++) {
		const server = createServer((req, res) =>
			handle(req, res, port).catch(() => {
				if (!res.headersSent) res.writeHead(500);
				res.end();
			}),
		);
		try {
			await new Promise<void>((ok, fail) => {
				server.once("error", fail);
				server.listen(port, "127.0.0.1", ok);
			});
		} catch (e) {
			if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
			continue;
		}
		return {
			port,
			stop: () =>
				new Promise<void>((done) => {
					server.close(() => done());
					server.closeAllConnections();
				}),
		};
	}
	throw new Error(
		first === last
			? `Port ${first} is in use.`
			: `Ports ${first} to ${last} are in use.`,
	);
}

/** equip ui [--port N]: returns an exit code when it doesn't start, else undefined and the server keeps running. */
export async function uiCommand(args: string[]) {
	let port: number | undefined = Number.NaN;
	try {
		const { values } = parseArgs({
			args,
			options: { port: { type: "string" } },
			strict: true,
		});
		port = values.port === undefined ? undefined : Number(values.port);
	} catch {}
	if (
		port !== undefined &&
		!(Number.isInteger(port) && port > 0 && port < 65536)
	) {
		console.error("Usage: equip ui [--port N]");
		return 2;
	}
	if (!existsSync(join(DIST, SHELL))) {
		console.error(
			existsSync(resolve(DIST, "../../src/cli.ts"))
				? `No UI build in ${DIST}. Run bun run build in ${resolve(DIST, "../..")} first.`
				: `No UI build in ${DIST}: this install of @kevinkrs/equip is incomplete. Reinstall it.`,
		);
		return 1;
	}
	if (staleBuild(DIST))
		console.error(
			`warning  The UI build is older than the source: run bun run build in ${resolve(DIST, "../..")} to see the current UI.`,
		);
	const repo = repoRoot(process.env);
	let server: Awaited<ReturnType<typeof startUi>>;
	try {
		server = await startUi({ repo, port });
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
		return 1;
	}
	console.log(
		`Equip UI for ${basename(resolve(repo))}: http://127.0.0.1:${server.port}`,
	);
}
