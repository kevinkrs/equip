import { existsSync, readFileSync } from "node:fs";
import { COLLECTOR, docker, NETWORK, taskEnv, withSandbox } from "./sandbox";

// bun bench/sandbox-check.ts: proves the egress lock and the collector with real containers. Needs no credential.
const CURL =
	"curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93";
const runDir = `.bench/sandbox-check/${new Date().toISOString().replace(/[:.]/g, "-")}`;

const curl = (env: Record<string, string>, args: string[]) => {
	const r = docker([
		"run",
		"--rm",
		"--network",
		NETWORK,
		...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
		CURL,
		"-sS",
		"--max-time",
		"15",
		"-o",
		"/dev/null",
		"-w",
		"%{http_code}",
		...args,
	]);
	return { code: r.code, status: r.out.trim(), err: r.err.trim() };
};

let failed = 0;
const check = (name: string, ok: boolean, detail: string) => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${detail})`);
};
const reached = (name: string, r: ReturnType<typeof curl>) =>
	check(
		name,
		r.code === 0 && r.status !== "000",
		`exit ${r.code}, HTTP ${r.status}`,
	);
const blocked = (name: string, r: ReturnType<typeof curl>) =>
	check(name, r.code !== 0, `exit ${r.code}: ${r.err.split("\n").at(-1)}`);

const marker = `sandbox-check-${Date.now()}`;
await withSandbox(runDir, async ({ otelFile }) => {
	const env = taskEnv();
	reached(
		"proxy env: https://api.anthropic.com answers",
		curl(env, ["https://api.anthropic.com"]),
	);
	blocked(
		"proxy env: https://example.com is refused",
		curl(env, ["https://example.com"]),
	);
	const plain = curl({}, ["-x", env.HTTP_PROXY, "http://api.anthropic.com"]);
	check(
		"proxy: plain HTTP, even to api.anthropic.com, is denied",
		plain.status === "403",
		`exit ${plain.code}, HTTP ${plain.status}`,
	);
	blocked(
		"no proxy env: https://api.anthropic.com has no route",
		curl({}, ["https://api.anthropic.com"]),
	);
	blocked(
		"no proxy env: https://example.com has no route",
		curl({}, ["https://example.com"]),
	);
	blocked(
		"no proxy env: https://1.1.1.1 (no DNS needed) has no route",
		curl({}, ["https://1.1.1.1"]),
	);
	const post = curl(env, [
		"-X",
		"POST",
		"-H",
		"Content-Type: application/json",
		"-d",
		JSON.stringify({
			resourceLogs: [
				{ scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }] },
			],
		}),
		`http://${COLLECTOR}:4318/v1/logs`,
	]);
	check(
		"OTLP POST to the collector is accepted",
		post.code === 0 && post.status === "200",
		`exit ${post.code}, HTTP ${post.status}`,
	);
	// The file exporter flushes every second.
	let landed = false;
	for (let i = 0; i < 20 && !landed; i++) {
		await new Promise((done) => setTimeout(done, 500));
		landed =
			existsSync(otelFile) && readFileSync(otelFile, "utf8").includes(marker);
	}
	check("the OTLP record lands in the file exporter output", landed, otelFile);
});

const left = [
	docker(["ps", "-aq", "--filter", `name=^${NETWORK}`]).out.trim(),
	docker(["network", "ls", "-q", "--filter", `name=^${NETWORK}$`]).out.trim(),
].filter(Boolean);
check(
	"teardown leaves no containers or networks",
	!left.length,
	left.join(" ") || "none left",
);
process.exit(failed ? 1 : 0);
