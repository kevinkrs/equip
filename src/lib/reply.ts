import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { createServerFn } from "@tanstack/react-start";
import { AgentAddress, Client } from "langsmith";
import { triage } from "./agent";
import { recordTriage } from "./store";
import { flushTracing } from "./tracing";

export const reply = createServerFn({ method: "POST" })
	.validator((text: string) => text)
	.handler(async ({ data: text }) => {
		try {
			await recordTriage(import.meta.env.VITE_CONVEX_URL, text, () =>
				triage(text),
			);
		} catch {
			// The failure is already stored and shown by the app.
		} finally {
			await awaitAllCallbacks();
			await flushTracing();
		}
	});

// Recorded as feedback on the triage trace, so the dashboard can show how often a setup was too light.
export const escalate = createServerFn({ method: "POST" })
	.validator((runId: string) => runId)
	.handler(async ({ data: runId }) => {
		await new Client().createFeedback({
			runId,
			address: new AgentAddress(
				process.env.LANGSMITH_AGENT_ID ?? "",
				process.env.LANGSMITH_AGENT_ENVIRONMENT ?? "",
			),
			key: "setup_too_light",
			score: 1,
		});
	});
