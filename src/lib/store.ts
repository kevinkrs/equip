import { ConvexHttpClient } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { triage } from "./agent";

// Records a triage for the web app. The ticket is stored first, so the app shows it while it is assessed.
// Recording is a side effect: a Convex that is down gives one warning and never fails the triage.
export async function recordTriage(
	convexUrl: string,
	text: string,
	run: () => ReturnType<typeof triage>,
) {
	const convex = new ConvexHttpClient(convexUrl);
	let reachable = true;
	const send = async (message: FunctionArgs<typeof api.messages.send>) => {
		if (!reachable) return;
		await convex.mutation(api.messages.send, message).catch((e) => {
			reachable = false;
			console.error(
				`warning  Could not record the triage in Convex at ${convexUrl}: ${e instanceof Error ? e.message : e}`,
			);
		});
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
		});
		throw e;
	}
}
