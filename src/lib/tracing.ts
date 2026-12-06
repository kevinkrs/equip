import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Serialized } from "@langchain/core/load/serializable";
import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import type { ChatGeneration, LLMResult } from "@langchain/core/outputs";
import {
	type Attributes,
	context,
	type Span,
	SpanKind,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
	BatchSpanProcessor,
	type SpanExporter,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { config } from "./settings";

// config.ts decides whether OTLP runs. The exporter reads the endpoint and OTEL_EXPORTER_OTLP_HEADERS itself.
export function startTracing(
	otlp: boolean,
	exporter: SpanExporter = new OTLPTraceExporter(),
	env: Record<string, string | undefined> = process.env,
) {
	if (!otlp) return undefined;
	const provider = new TracerProvider({
		resource: resourceFromAttributes({
			"service.name": env.OTEL_SERVICE_NAME || "orca",
		}),
		spanProcessors: [new BatchSpanProcessor({ exporter })],
	});
	context.setGlobalContextManager(
		new AsyncLocalStorageContextManager().enable(),
	);
	trace.setGlobalTracerProvider(provider);
	return provider;
}

// LangChain reads these on every run; an old .env would add its LangSmith tracer, a second trace with the ticket text.
for (const v of [
	"LANGSMITH_TRACING",
	"LANGSMITH_TRACING_V2",
	"LANGCHAIN_TRACING",
	"LANGCHAIN_TRACING_V2",
])
	process.env[v] = "false";

const provider = startTracing(config.otlp);

// Sends the spans still queued. A tracing backend that is down never fails the triage.
export const flushTracing = () =>
	provider
		?.forceFlush()
		.catch((e) => console.error("Could not export the trace:", e));

const tracer = () => trace.getTracer("orca");

// Only the error's class reaches the backend: a message or stack can quote the ticket.
function fail(s: Span, e: unknown) {
	const name = e instanceof Error ? e.name : typeof e;
	s.recordException({ name });
	s.setAttribute("error.type", name);
	s.setStatus({ code: SpanStatusCode.ERROR });
}

// Runs fn inside an active span, so spans opened within it become its children.
export const span = <T>(name: string, fn: (s: Span) => Promise<T>) =>
	tracer().startActiveSpan(name, async (s) => {
		try {
			return await fn(s);
		} catch (e) {
			fail(s, e);
			throw e;
		} finally {
			s.end();
		}
	});

// One span per LangChain chat model and tool run, under the active span.
// Names and attributes follow the OTel GenAI semantic conventions v0.1.0 (github.com/open-telemetry/semantic-conventions-genai).
// Message content, tool arguments and results stay out: they are opt-in in the spec, and tickets can hold personal data.
export class OtelCallbackHandler extends BaseCallbackHandler {
	name = "otel";
	awaitHandlers = true;
	spans = new Map<string, Span>();

	open(runId: string, name: string, kind: SpanKind, attributes: Attributes) {
		this.spans.set(runId, tracer().startSpan(name, { kind, attributes }));
	}
	close(runId: string, attributes: Attributes = {}, error?: Error) {
		const s = this.spans.get(runId);
		if (!s) return;
		this.spans.delete(runId);
		s.setAttributes(attributes);
		if (error) fail(s, error);
		s.end();
	}

	handleChatModelStart(
		_llm: Serialized,
		_messages: BaseMessage[][],
		runId: string,
		_parentRunId?: string,
		_extraParams?: Record<string, unknown>,
		_tags?: string[],
		metadata?: Record<string, unknown>,
	) {
		const model = metadata?.ls_model_name as string | undefined;
		this.open(runId, model ? `chat ${model}` : "chat", SpanKind.CLIENT, {
			"gen_ai.operation.name": "chat",
			// LangChain's provider ids for Anthropic and OpenAI are the spec's well-known values.
			"gen_ai.provider.name": metadata?.ls_provider as string | undefined,
			"gen_ai.request.model": model,
		});
	}
	handleLLMEnd(output: LLMResult, runId: string) {
		const message = (output.generations[0]?.[0] as ChatGeneration | undefined)
			?.message as AIMessage | undefined;
		const meta = message?.response_metadata;
		const usage = message?.usage_metadata;
		const cache = usage?.input_token_details;
		this.close(runId, {
			"gen_ai.response.model": meta?.model_name ?? meta?.model,
			// The total, cache reads and writes included, as LangChain reports it.
			"gen_ai.usage.input_tokens": usage?.input_tokens,
			"gen_ai.usage.output_tokens": usage?.output_tokens,
			...(cache?.cache_read !== undefined && {
				"gen_ai.usage.cache_read.input_tokens": cache.cache_read,
			}),
			...(cache?.cache_creation !== undefined && {
				"gen_ai.usage.cache_creation.input_tokens": cache.cache_creation,
			}),
		});
	}
	handleLLMError(error: Error, runId: string) {
		this.close(runId, {}, error);
	}
	handleToolStart(
		_tool: Serialized,
		_input: string,
		runId: string,
		_parentRunId?: string,
		_tags?: string[],
		_metadata?: Record<string, unknown>,
		runName?: string,
		toolCallId?: string,
	) {
		this.open(runId, `execute_tool ${runName}`, SpanKind.INTERNAL, {
			"gen_ai.operation.name": "execute_tool",
			"gen_ai.tool.name": runName,
			"gen_ai.tool.call.id": toolCallId,
		});
	}
	handleToolEnd(_output: unknown, runId: string) {
		this.close(runId);
	}
	handleToolError(error: Error, runId: string) {
		this.close(runId, {}, error);
	}
}
