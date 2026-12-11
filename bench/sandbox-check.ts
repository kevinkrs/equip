import { existsSync, readFileSync } from "node:fs";
import {
	COLLECTOR,
	NETWORK,
	named,
	PROXY,
	taskEnv,
	withSandbox,
} from "./sandbox";
import { docker } from "./sh";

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
const LISTENER = "equip-bench-check-listener";
const LISTEN_PORT = "18765";
// Only no route, unreachable or a timeout count. "Connection refused" means the host answered, so it fails.
const UNREACHABLE =
	/Could not resolve host|Resolving timed out|Network unreachable|No route to host|Host is unreachable|Connection timed out/;
const unreachable = (name: string, url: string) => {
	const r = curl({}, ["-v", "--max-time", "5", url]);
	const why = r.err.match(UNREACHABLE)?.[0];
	check(
		name,
		r.code !== 0 && !!why && !r.err.includes("Connection refused"),
		`exit ${r.code}: ${why ?? r.err.split("\n").at(-1)}`,
	);
};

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
	unreachable(
		"no proxy env: https://1.1.1.1 (no DNS needed) has no route",
		"https://1.1.1.1",
	);
	const dns = onNetwork({}, ["--entrypoint", "nslookup", CURL, "example.com"]);
	check(
		"DNS: example.com does not resolve on the task network",
		dns.code !== 0 && /can't find example\.com/.test(dns.out),
		`exit ${dns.code}: ${dns.out.split("\n").at(-1)}`,
	);
	// A real listener in the Docker host's network, so a reachable host connects instead of being refused.
	docker([
		"run",
		"-d",
		"--rm",
		"--name",
		LISTENER,
		"--network",
		"host",
		"--entrypoint",
		"nc",
		CURL,
		"-lk",
		"-p",
		LISTEN_PORT,
	]);
	try {
		const gatewayOf = (network: string) =>
			JSON.parse(docker(["network", "inspect", network]).out)[0].IPAM.Config[0]
				?.Gateway as string | undefined;
		const gateway = gatewayOf(NETWORK);
		const ipv6 = JSON.parse(docker(["network", "inspect", NETWORK]).out)[0]
			.EnableIPv6;
		check(
			"host: the task network has IPv6 off",
			ipv6 === false,
			`EnableIPv6 ${ipv6}`,
		);
		check(
			"host: the task network has no gateway address",
			!gateway,
			gateway ?? "none",
		);
		for (const host of [
			"host.docker.internal",
			"host.internal",
			"host.orb.internal",
			// OrbStack's fixed address for the Mac, in case the name stops resolving only.
			"0.250.250.254",
			gateway,
			gatewayOf("bridge"),
		].filter(Boolean))
			unreachable(
				`host: ${host}:${LISTEN_PORT} is unreachable`,
				`http://${host}:${LISTEN_PORT}`,
			);
	} finally {
		docker(["rm", "-f", LISTENER]);
	}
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
	docker(["ps", "-aq", ...named(PROXY, COLLECTOR, LISTENER)]).out.trim(),
	docker(["network", "ls", "-q", ...named(NETWORK)]).out.trim(),
].filter(Boolean);
check(
	"teardown leaves no containers or networks",
	!left.length,
	left.join(" ") || "none left",
);
process.exit(failed ? 1 : 0);
