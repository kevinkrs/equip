import { ConvexHttpClient } from "convex/browser";
import { api } from "../../convex/_generated/api";
import type { triage } from "./agent";

// Records a triage for the web app, which only monitors. The ticket is stored first, so the app shows it while it is assessed.
export async function recordTriage(
	convexUrl: string,
	text: string,
	run: () => ReturnType<typeof triage>,
) {
	const convex = new ConvexHttpClient(convexUrl);
	await convex.mutation(api.messages.send, { role: "user", text });
	try {
		const t = await run();
		await convex.mutation(api.messages.send, {
			role: "assistant",
			runId: t.runId,
			triage: t,
			text: `Hardness ${t.hardness.score}/5, ${t.hardness.label}. ${t.setup.summary}`,
		});
		return t;
	} catch (e) {
		await convex.mutation(api.messages.send, {
			role: "assistant",
			text: `Triage failed: ${e instanceof Error ? e.message : e}`,
		});
		throw e;
	}
}
