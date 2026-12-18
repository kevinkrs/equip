import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pkg, setupOf } from "#/executor/fixtures";
import { handoffOf } from "#/executor/handoff";
import { equipDir } from "./home";
import { distOf, staleBuild, startUi } from "./ui-server";

test("the build folder is a decoded path, so a clone path with a space or ü still finds it", () => {
	assert.equal(
		distOf("file:///Users/a%20b/gr%C3%BCn/src/lib/ui-server.ts"),
		"/Users/a b/grün/dist/client",
	);
});

const home = mkdtempSync(join(tmpdir(), "ui-home-"));
const repo = join(mkdtempSync(join(tmpdir(), "ui-repo-")), "shop");
// A file next to the build, which no request may reach.
const outside = mkdtempSync(join(tmpdir(), "ui-"));
writeFileSync(join(outside, "ui-secret.txt"), "secret");
const dist = join(outside, "dist");
mkdirSync(join(dist, "assets"), { recursive: true });
writeFileSync(join(dist, "_shell.html"), "<html>shell</html>");
writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");

const setups = equipDir("setups", repo, home);
mkdirSync(setups, { recursive: true });
const older = setupOf([pkg("a", 2)]);
const newer = {
	...setupOf([pkg("b", 2)]),
	ticket: { ...older.ticket, title: "Newer" },
};
writeFileSync(
	join(setups, "2026-12-01T10-00-00-000Z-fix-pay.json"),
	JSON.stringify(older),
);
writeFileSync(
	join(setups, "2026-12-02T10-00-00-000Z-newer.json"),
	JSON.stringify(newer),
);
writeFileSync(
	join(setups, "2026-12-03T10-00-00-000Z-broken.json"),
	"{ not json",
);
writeFileSync(
	join(setups, "2026-12-04T10-00-00-000Z-old-shape.json"),
	'{"role":"assistant"}',
);
writeFileSync(join(setups, "notes.json"), JSON.stringify(older));

// A random free port for most tests; only the default-port test uses the 4600 range.
const server = await startUi({
	repo,
	home,
	dist,
	port: 20000 + Math.floor(Math.random() * 20000),
});
after(() => server.stop());
const base = `http://127.0.0.1:${server.port}`;
const own = `127.0.0.1:${server.port}`;

test("the list holds the setups that parse, newest first, and the repo's name", async () => {
	const r = await fetch(`${base}/api/setups`);
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("access-control-allow-origin"), null);
	assert.deepStrictEqual(await r.json(), {
		repo: "shop",
		setups: [
			{
				id: "2026-12-02T10-00-00-000Z-newer",
				title: "Newer",
				score: newer.hardness.score,
			},
			{
				id: "2026-12-01T10-00-00-000Z-fix-pay",
				title: "Fix pay",
				score: older.hardness.score,
			},
		],
	});
});

test("one setup is read by its id; anything not in the listing is 404", async () => {
	const r = await fetch(`${base}/api/setups/2026-12-01T10-00-00-000Z-fix-pay`);
	assert.deepStrictEqual(await r.json(), JSON.parse(JSON.stringify(older)));
	for (const id of [
		"2026-12-03T10-00-00-000Z-broken",
		"notes",
		"..%2Fx",
		"..%2F..%2F..%2Fui-secret.txt",
		"%E0%A4%A",
	])
		assert.equal((await fetch(`${base}/api/setups/${id}`)).status, 404, id);
});

test("localhost is accepted; any other Host is refused", async () => {
	const ok = await fetch(`http://localhost:${server.port}/api/setups`).catch(
		() => undefined,
	);
	// localhost may resolve to ::1 only, where nothing listens; the Host header is what's checked.
	if (ok) assert.equal(ok.status, 200);
	for (const host of [
		"evil.example",
		`evil.example:${server.port}`,
		"127.0.0.1:1",
	]) {
		const r = await fetch(`${base}/api/setups`, { headers: { Host: host } });
		assert.equal(r.status, 403, host);
	}
});

test("a POST from another Origin, or with none, is refused", async () => {
	for (const origin of [undefined, "http://evil.example", `https://${own}`]) {
		const r = await fetch(`${base}/api/handoff`, {
			method: "POST",
			headers: origin ? { Origin: origin } : {},
			body: JSON.stringify(older),
		});
		assert.equal(r.status, 403, origin);
	}
});

test("the handoff route gives the same command as handoffOf", async () => {
	const r = await fetch(`${base}/api/handoff`, {
		method: "POST",
		headers: { Origin: `http://${own}`, "Content-Type": "application/json" },
		body: JSON.stringify(older),
	});
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("access-control-allow-origin"), null);
	const body = await r.json();
	assert.ok("command" in body);
	assert.deepStrictEqual(body, handoffOf(JSON.parse(JSON.stringify(older))));
});

test("static files come from the build, and any other path gets the shell", async () => {
	const js = await fetch(`${base}/assets/app.js`);
	assert.equal(
		js.headers.get("content-type"),
		"text/javascript; charset=utf-8",
	);
	assert.equal(await js.text(), "console.log(1)");
	for (const path of [
		"/",
		"/some/route",
		"/..%2Fui-secret.txt",
		"/%2e%2e/ui-secret.txt",
	])
		assert.equal(
			await (await fetch(`${base}${path}`)).text(),
			"<html>shell</html>",
			path,
		);
});

test("a port the user picked that is taken is refused, not swapped", async () => {
	await assert.rejects(startUi({ repo, home, dist, port: server.port }), {
		message: `Port ${server.port} is in use.`,
	});
});

test("without --port, a taken default moves to the next free port", async () => {
	const first = await startUi({ repo, home, dist });
	const second = await startUi({ repo, home, dist });
	try {
		// A real `equip ui` may hold ports in the range too, so only the order and the range are fixed.
		assert.ok(first.port >= 4600 && second.port > first.port);
		assert.ok(second.port <= 4619);
	} finally {
		await first.stop();
		await second.stop();
	}
});

test("a clone's UI build older than its source is stale; a package install without src never is", () => {
	const root = mkdtempSync(join(tmpdir(), "ui-stale-"));
	const dist = join(root, "dist", "client");
	mkdirSync(dist, { recursive: true });
	writeFileSync(join(dist, "_shell.html"), "");
	assert.equal(staleBuild(dist), false, "no src/: a package install");
	mkdirSync(join(root, "src", "routes"), { recursive: true });
	writeFileSync(join(root, "src", "cli.ts"), "");
	const page = join(root, "src", "routes", "index.tsx");
	writeFileSync(page, "");
	const old = new Date(Date.now() - 60_000);
	utimesSync(page, old, old);
	assert.equal(staleBuild(dist), false, "source older than the build");
	const future = new Date(Date.now() + 60_000);
	utimesSync(page, future, future);
	assert.equal(staleBuild(dist), true, "source changed after the build");
	utimesSync(page, old, old);
	// An editor's lock file is a dangling symlink; it must not stop the UI.
	symlinkSync("user@host.123", join(root, "src", "routes", ".#index.tsx"));
	assert.equal(staleBuild(dist), false, "a dangling symlink is skipped");
});
