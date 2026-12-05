import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Pinned by digest; the tag is for the reader.
const IMAGES = {
	// Canonical's Squid 7.2 on Ubuntu 26.04, rebuilt for security fixes.
	proxy:
		"ubuntu/squid:7.2-26.04@sha256:51e524f1b8c72b5ce15c288ba0b1618771cee09dc1a317b0dd7d81dc4f441312",
	// The core distribution, which ships the otlp receiver and the file exporter.
	collector:
		"otel/opentelemetry-collector:0.166.0@sha256:5dfb40297a8da893e4e9b6b98d3ddbdd9082f73611170d6381e355e08b235334",
};

// Fixed names: one sandbox per machine; up() refuses while one runs and clears what a crashed run left.
export const NETWORK = "orca-bench";
export const PROXY = "orca-bench-proxy";
export const COLLECTOR = "orca-bench-otel";

const config = (name: string) => new URL(name, import.meta.url).pathname;

export const docker = (args: string[], input?: string) => {
	const r = spawnSync("docker", args, {
		input,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) throw r.error;
	return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
};

const must = (args: string[]) => {
	const r = docker(args);
	if (r.code)
		throw new Error(
			`docker ${args.slice(0, 2).join(" ")} exited ${r.code}: ${r.err.trim()}`,
		);
	return r.out;
};

/** Maps BENCH_CREDENTIAL to the variable Claude Code reads. Never logs the value. */
export function credentialEnv(
	credential: string | undefined,
): Record<string, string> {
	const value = credential?.trim();
	if (!value) throw new Error("BENCH_CREDENTIAL is empty");
	// Claude Code's own check for an OAuth token (isAnthropicOAuthToken in the 2.1.337 binary).
	return value.startsWith("sk-ant-oat")
		? { CLAUDE_CODE_OAUTH_TOKEN: value }
		: { ANTHROPIC_API_KEY: value };
}

/** The env a task container on the sandbox network needs: the proxy, and telemetry to the collector. */
export const taskEnv = (): Record<string, string> => ({
	HTTPS_PROXY: `http://${PROXY}:3128`,
	CLAUDE_CODE_ENABLE_TELEMETRY: "1",
	CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
	OTEL_LOGS_EXPORTER: "otlp",
	OTEL_METRICS_EXPORTER: "otlp",
	OTEL_TRACES_EXPORTER: "otlp",
	OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
	OTEL_EXPORTER_OTLP_ENDPOINT: `http://${COLLECTOR}:4318`,
});

const waitFor = async (what: string, ready: () => boolean) => {
	for (let i = 0; i < 60; i++) {
		if (ready()) return;
		await new Promise((done) => setTimeout(done, 500));
	}
	throw new Error(`${what} was not ready within 30 s`);
};

export const named = (...names: string[]) =>
	names.flatMap((n) => ["--filter", `name=^${n}$`]);

/** Removes the sandbox, every container still on its network, and the network. Safe to call when none exist. */
function down() {
	const attached = docker([
		"ps",
		"-a",
		"--filter",
		`network=${NETWORK}`,
		"--format",
		"{{.Names}}",
	]).out.split("\n");
	// By name and deduplicated: docker rm fails when one container is named twice.
	const containers = new Set([PROXY, COLLECTOR, ...attached].filter(Boolean));
	for (const args of [
		["rm", "-f", ...containers],
		["network", "rm", NETWORK],
	]) {
		const r = docker(args);
		if (r.code && !/No such|not found/i.test(r.err))
			throw new Error(`docker ${args.join(" ")} exited ${r.code}: ${r.err}`);
	}
}

/** Starts the internal network, the egress proxy and the collector; telemetry lands in <runDir>/otel/otel.jsonl. */
async function up(runDir: string) {
	// withSandbox checked that nothing runs, so what is left is from a crashed run.
	down();
	const out = resolve(runDir, "otel");
	mkdirSync(out, { recursive: true });
	// isolated: the bridge gets no address, so the Docker host's own services are unreachable too.
	must([
		"network",
		"create",
		"--internal",
		// isolated covers IPv4 only, so no IPv6 even where the daemon defaults to dual stack.
		"--ipv6=false",
		"-o",
		"com.docker.network.bridge.gateway_mode_ipv4=isolated",
		NETWORK,
	]);
	// The proxy alone sits on both networks: the default bridge is its route out.
	must([
		"run",
		"-d",
		"--name",
		PROXY,
		"--network",
		"bridge",
		"-v",
		`${config("squid.conf")}:/etc/squid/squid.conf:ro`,
		IMAGES.proxy,
	]);
	must(["network", "connect", NETWORK, PROXY]);
	must([
		"run",
		"-d",
		"--name",
		COLLECTOR,
		"--network",
		NETWORK,
		// Runs as the host user, so the run record stays writable and removable.
		"--user",
		`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
		"-v",
		`${config("otel-collector.yaml")}:/etc/otelcol/config.yaml:ro`,
		"-v",
		`${out}:/out`,
		IMAGES.collector,
	]);
	// Squid logs to cache.log, which the image does not forward to docker logs.
	await waitFor(
		PROXY,
		() =>
			!docker([
				"exec",
				PROXY,
				"grep",
				"-q",
				"Accepting HTTP Socket connections",
				"/var/log/squid/cache.log",
			]).code,
	);
	await waitFor(COLLECTOR, () =>
		docker(["logs", COLLECTOR]).err.includes("Everything is ready"),
	);
	return { otelFile: join(out, "otel.jsonl") };
}

/** Runs fn inside a fresh sandbox and always tears it down, on Ctrl-C too. */
export async function withSandbox<T>(
	runDir: string,
	fn: (sandbox: Awaited<ReturnType<typeof up>>) => Promise<T>,
) {
	// Before the try: the finally's down() would tear down the sandbox that is running.
	if (docker(["ps", "-q", ...named(PROXY, COLLECTOR)]).out.trim())
		throw new Error("a sandbox is already running");
	const interrupted = () => {
		down();
		process.exit(130);
	};
	process.once("SIGINT", interrupted);
	try {
		return await fn(await up(runDir));
	} finally {
		process.off("SIGINT", interrupted);
		down();
	}
}
