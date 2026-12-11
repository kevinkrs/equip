import { createReadStream, existsSync, statSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { handoffOf } from "#/executor/handoff";
import { repoRoot } from "./config";
import { listSetups, readSetup } from "./home";

// Where `vite build` with SPA mode writes the client and its shell page: dist/client of the clone, or next to the bundled dist/equip.mjs.
export const distOf = (moduleUrl: string) =>
	fileURLToPath(
		new URL(
			moduleUrl.endsWith("/dist/equip.mjs") ? "client" : "../../dist/client",
			moduleUrl,
		),
	);
export const DIST = distOf(import.meta.url);
const SHELL = "_shell.html";
// Browsers refuse a module script without a JavaScript type, so the build's file types are named.
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
};

type Options = { repo: string; home?: string; port?: number; dist?: string };

const isFile = (path: string) => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

async function bodyOf(req: IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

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
				body = JSON.parse(await bodyOf(req));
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
		res.writeHead(200, {
			"Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
		});
		createReadStream(path)
			.on("error", () => res.destroy())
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
			handle(req, res, (server.address() as AddressInfo).port).catch(() => {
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
			port: (server.address() as AddressInfo).port,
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
			`No UI build in ${DIST}. Run bun run build in ${resolve(DIST, "../..")} first.`,
		);
		return 1;
	}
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
