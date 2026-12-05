import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Pinned by digest; the tag is for the reader.
export const IMAGES = {
	// Canonical's Squid 7.2 on Ubuntu 26.04, rebuilt for security fixes.
	proxy:
		"ubuntu/squid:7.2-26.04@sha256:51e524f1b8c72b5ce15c288ba0b1618771cee09dc1a317b0dd7d81dc4f441312",
	// The core distribution, which ships the otlp receiver and the file exporter.
	collector:
		"otel/opentelemetry-collector:0.166.0@sha256:5dfb40297a8da893e4e9b6b98d3ddbdd9082f73611170d6381e355e08b235334",
};

// Fixed names: one sandbox per machine; up() clears what a crashed run left.
export const NETWORK = "orca-bench";
export const PROXY = "orca-bench-proxy";
export const COLLECTOR = "orca-bench-otel";
const PROXY_URL = `http://${PROXY}:3128`;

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
	HTTPS_PROXY: PROXY_URL,
	HTTP_PROXY: PROXY_URL,
	NO_PROXY: COLLECTOR,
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

/** Removes the sandbox containers and network. Safe to call when none exist. */
export function down() {
	for (const args of [
		["rm", "-f", PROXY, COLLECTOR],
		["network", "rm", NETWORK],
	]) {
		const r = docker(args);
		if (r.code && !/No such|not found/i.test(r.err))
			throw new Error(`docker ${args.join(" ")} exited ${r.code}: ${r.err}`);
	}
}

/** Starts the internal network, the egress proxy and the collector; telemetry lands in <runDir>/otel/otel.jsonl. */
export async function up(runDir: string) {
	const out = resolve(runDir, "otel");
	mkdirSync(out, { recursive: true });
	down();
	try {
		must(["network", "create", "--internal", NETWORK]);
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
	} catch (e) {
		down();
		throw e;
	}
	return { otelFile: join(out, "otel.jsonl") };
}

/** Runs fn inside a fresh sandbox and always tears it down. */
export async function withSandbox<T>(
	runDir: string,
	fn: (sandbox: Awaited<ReturnType<typeof up>>) => Promise<T>,
) {
	const sandbox = await up(runDir);
	try {
		return await fn(sandbox);
	} finally {
		down();
	}
}
