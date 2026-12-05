import { existsSync, readFileSync } from "node:fs";
import {
	COLLECTOR,
	docker,
	NETWORK,
	PROXY,
	taskEnv,
	withSandbox,
} from "./sandbox";

// bun bench/sandbox-check.ts: proves the egress lock and the collector with real containers. Needs no credential.
const CURL =
	"curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93";
const runDir = `.bench/sandbox-check/${new Date().toISOString().replace(/[:.]/g, "-")}`;

const onNetwork = (env: Record<string, string>, args: string[]) => {
	const r = docker([
		"run",
		"--rm",
		"--network",
		NETWORK,
		...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
		...args,
	]);
	return { code: r.code, out: r.out.trim(), err: r.err.trim() };
};
const curl = (env: Record<string, string>, args: string[]) => {
	const r = onNetwork(env, [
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
	return { ...r, status: r.out };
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
// Each refusal must be the expected curl error, not just any failure.
const blocked = (
	name: string,
	r: ReturnType<typeof curl>,
	exit: number,
	error: string,
) =>
	check(
		name,
		r.code === exit && r.err.includes(error),
		`exit ${r.code}: ${r.err.split("\n").at(-1)}`,
	);
const REFUSED = "CONNECT tunnel failed, response 403";
const NO_DNS = "Could not resolve host";
const NO_ROUTE = "Failed to connect";

const marker = `sandbox-check-${Date.now()}`;
await withSandbox(runDir, async ({ otelFile }) => {
	const env = taskEnv();
	const proxy = env.HTTPS_PROXY;
	reached(
		"proxy env: https://api.anthropic.com answers",
		curl(env, ["https://api.anthropic.com"]),
	);
	blocked(
		"proxy env: https://example.com is refused",
		curl(env, ["https://example.com"]),
		7,
		REFUSED,
	);
	blocked(
		"proxy: an IP literal (https://1.1.1.1) is refused",
		curl({}, ["-x", proxy, "https://1.1.1.1"]),
		7,
		REFUSED,
	);
	const plain = curl({}, ["-x", proxy, "http://api.anthropic.com"]);
	check(
		"proxy: plain HTTP, even to api.anthropic.com, is denied",
		plain.status === "403",
		`exit ${plain.code}, HTTP ${plain.status}`,
	);
	blocked(
		"no proxy env: https://api.anthropic.com has no route",
		curl({}, ["https://api.anthropic.com"]),
		6,
		NO_DNS,
	);
	blocked(
		"no proxy env: https://example.com has no route",
		curl({}, ["https://example.com"]),
		6,
		NO_DNS,
	);
	blocked(
		"no proxy env: https://1.1.1.1 (no DNS needed) has no route",
		curl({}, ["https://1.1.1.1"]),
		7,
		NO_ROUTE,
	);
	const dns = onNetwork({}, ["--entrypoint", "nslookup", CURL, "example.com"]);
	check(
		"DNS: example.com does not resolve on the task network",
		dns.code !== 0 && /can't find example\.com/.test(dns.out),
		`exit ${dns.code}: ${dns.out.split("\n").at(-1)}`,
	);
	for (const host of ["host.docker.internal", "host.internal"])
		blocked(
			`host: ${host} does not resolve`,
			curl({}, [`http://${host}`]),
			6,
			NO_DNS,
		);
	const gateway = JSON.parse(docker(["network", "inspect", NETWORK]).out)[0]
		.IPAM.Config[0].Gateway;
	blocked(
		`host: the network gateway ${gateway} has no route`,
		curl({}, [`http://${gateway}`]),
		7,
		NO_ROUTE,
	);
	const post = curl({}, [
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
		`${env.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/logs`,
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
	...[PROXY, COLLECTOR].map((n) =>
		docker(["ps", "-aq", "--filter", `name=^${n}$`]).out.trim(),
	),
	docker(["network", "ls", "-q", "--filter", `name=^${NETWORK}$`]).out.trim(),
].filter(Boolean);
check(
	"teardown leaves no containers or networks",
	!left.length,
	left.join(" ") || "none left",
);
process.exit(failed ? 1 : 0);
