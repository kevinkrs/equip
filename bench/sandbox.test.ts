import assert from "node:assert";
import { test } from "node:test";
import { credentialEnv, taskEnv } from "./sandbox";

test("an OAuth token goes in as CLAUDE_CODE_OAUTH_TOKEN", () => {
	assert.deepEqual(credentialEnv("sk-ant-oat01-fake"), {
		CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake",
	});
});

test("any other credential goes in as ANTHROPIC_API_KEY", () => {
	assert.deepEqual(credentialEnv("sk-ant-api03-fake"), {
		ANTHROPIC_API_KEY: "sk-ant-api03-fake",
	});
});

test("an empty or missing credential throws without echoing a value", () => {
	assert.throws(() => credentialEnv(""), /^Error: BENCH_CREDENTIAL is empty/);
	assert.throws(() => credentialEnv("  \n"), /BENCH_CREDENTIAL is empty/);
	assert.throws(() => credentialEnv(undefined), /BENCH_CREDENTIAL is empty/);
});

test("a task container reaches the API only through the proxy and the collector directly", () => {
	assert.deepEqual(taskEnv(), {
		HTTPS_PROXY: "http://orca-bench-proxy:3128",
		HTTP_PROXY: "http://orca-bench-proxy:3128",
		NO_PROXY: "orca-bench-otel",
		CLAUDE_CODE_ENABLE_TELEMETRY: "1",
		CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
		OTEL_LOGS_EXPORTER: "otlp",
		OTEL_METRICS_EXPORTER: "otlp",
		OTEL_TRACES_EXPORTER: "otlp",
		OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
		OTEL_EXPORTER_OTLP_ENDPOINT: "http://orca-bench-otel:4318",
	});
});
