import { existsSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { handoffOf } from "#/executor/handoff";
import { repoRoot } from "./config";
import { listSetups, readSetup } from "./home";

// The project has no Bun types (adding them is a dependency change), so the two Bun APIs used here are declared.
declare const Bun: {
	serve(options: {
		hostname: string;
		port: number;
		fetch: (req: Request, server: { port?: number }) => Promise<Response>;
	}): { port: number; stop(closeActive?: boolean): Promise<void> };
	file(path: string): Blob & { exists(): Promise<boolean> };
};

// Where `vite build` with SPA mode writes the client and its shell page.
export const distOf = (moduleUrl: string) =>
	fileURLToPath(new URL("../../dist/client", moduleUrl));
export const DIST = distOf(import.meta.url);
const SHELL = "_shell.html";

type Options = { repo: string; home?: string; port?: number; dist?: string };

// One fetch handler holds every guard: the server can hand off setups, so only this machine's pages may talk to it.
function handler({ repo, home, dist = DIST }: Options) {
	const name = basename(resolve(repo));
	return async (req: Request, port: number) => {
		const own = [`127.0.0.1:${port}`, `localhost:${port}`];
		// A Host check blocks DNS rebinding: another site's name pointed at 127.0.0.1.
		if (!own.includes(req.headers.get("host") ?? ""))
			return new Response("Forbidden", { status: 403 });
		if (
			req.method === "POST" &&
			!own.map((h) => `http://${h}`).includes(req.headers.get("origin") ?? "")
		)
			return new Response("Forbidden", { status: 403 });
		const { pathname } = new URL(req.url);
		if (req.method === "GET" && pathname === "/api/setups")
			return Response.json({
				repo: name,
				setups: listSetups(repo, home),
			});
		if (req.method === "GET" && pathname.startsWith("/api/setups/")) {
			let id = "";
			try {
				id = decodeURIComponent(pathname.slice("/api/setups/".length));
			} catch {}
			const setup = id ? readSetup(id, repo, home) : undefined;
			return setup
				? Response.json(setup)
				: new Response("Not found", { status: 404 });
		}
		if (req.method === "POST" && pathname === "/api/handoff") {
			const body = await req.json().catch(() => undefined);
			return body === undefined
				? new Response("Bad request", { status: 400 })
				: Response.json(handoffOf(body));
		}
		if (req.method !== "GET") return new Response("Not found", { status: 404 });
		// pathname is not decoded, so an encoded "/" can't climb out of dist; the check catches anything else.
		const path = resolve(dist, `.${pathname}`);
		const file = Bun.file(path);
		if (path.startsWith(dist + sep) && (await file.exists()))
			return new Response(file);
		return new Response(Bun.file(join(dist, SHELL)), {
			headers: { "Content-Type": "text/html; charset=utf-8" },
		});
	};
}

// 4600 or the next free port: a second repo gets its own server. Not 4317/4318, the OTLP ports tracing may use.
// A port the user picked is used or refused, never swapped for another.
export function startUi(options: Options) {
	const fetch = handler(options);
	const first = options.port ?? 4600;
	const last = options.port === undefined ? first + 19 : first;
	for (let port = first; port <= last; port++)
		try {
			return Bun.serve({
				hostname: "127.0.0.1",
				port,
				fetch: (req, server) => fetch(req, server.port ?? port),
			});
		} catch (e) {
			if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
		}
	throw new Error(
		first === last
			? `Port ${first} is in use.`
			: `Ports ${first} to ${last} are in use.`,
	);
}

/** equip ui [--port N]: returns an exit code when it doesn't start, else undefined and the server keeps running. */
export function uiCommand(args: string[]) {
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
	let server: ReturnType<typeof startUi>;
	try {
		server = startUi({ repo, port });
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);
		return 1;
	}
	console.log(
		`Equip UI for ${basename(resolve(repo))}: http://127.0.0.1:${server.port}`,
	);
}
