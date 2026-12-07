import { ConvexHttpClient } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { triage } from "./agent";

// Records a triage for the web app. The ticket is stored first, so the app shows it while it is assessed.
// warn: recording is a side effect (the CLI). A Convex that can't be used gives one warning and never fails the triage.
// Without it (the web app, which shows nothing without Convex) a Convex failure fails the reply before any model call.
export async function recordTriage(
	convexUrl: string,
	text: string,
	run: () => ReturnType<typeof triage>,
	warn?: (message: string) => void,
) {
	let convex: ConvexHttpClient | undefined;
	const lost = (e: unknown) => {
		if (!warn) throw e;
		convex = undefined;
		warn(
			`warning  Could not record the triage in Convex at ${convexUrl}: ${e instanceof Error ? e.message : e}`,
		);
	};
	try {
		convex = new ConvexHttpClient(convexUrl);
	} catch (e) {
		lost(e);
	}
	const send = async (message: FunctionArgs<typeof api.messages.send>) => {
		if (convex) await convex.mutation(api.messages.send, message).catch(lost);
	};
	await send({ role: "user", text });
	try {
		const t = await run();
		await send({
			role: "assistant",
			runId: t.triage.traceId,
			triage: t,
			text: `Hardness ${t.hardness.score}/5, ${t.hardness.label}. ${t.setup.summary}`,
		});
		return t;
	} catch (e) {
		await send({
			role: "assistant",
			text: `Triage failed: ${e instanceof Error ? e.message : e}`,
		}).catch(() => {});
		throw e;
	}
}
