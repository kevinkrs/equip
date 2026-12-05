import { createServerFn } from "@tanstack/react-start";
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
			// Not awaited: a backend that is down would hold the reply for its retries. The server stays up and the batch timer exports.
			void flushTracing();
		}
	});
