import { z } from "zod";

// Demo tasks for the web app, keyed by made-up task ids that no real Asana task has.
export const MOCK_TASKS: Record<string, { name: string; notes: string }> = {
	"1001": {
		name: "Fix typo on pricing page",
		notes:
			"The heading says 'Priicing'. Change it to 'Pricing' in src/routes/pricing.tsx. Done when the heading reads 'Pricing'.",
	},
	"1002": {
		name: "Add CSV export to the cases list",
		notes:
			"Users want to download their submitted cases. Add an 'Export CSV' button to the cases list that downloads the currently filtered rows (id, title, status, submitted date). Done when the file opens in Excel with one row per case.",
	},
	"1003": {
		name: "Introduce Plus subscription",
		notes:
			"Introducing a new subscription that accompanies an existing product (Plus subscription, with faster processing time for submitted cases in legal tech) with its frontend components, a connection to the admin that should be able to block users + cancel their subscription, the backend calling Stripe API and checking the subscription state.",
	},
	"1005": {
		name: "Add a priority field to cases",
		notes:
			"Cases need a priority (low, normal, high). First add the column with a migration and default 'normal'. Then expose it in the cases API (read and update). Then, once the API returns it, show it as a badge in the cases list and add a filter. Done when a case's priority can be changed and the list can be filtered by it.",
	},
	"1004": {
		name: "Make the dashboard feel faster",
		notes: "Customers say the dashboard is slow sometimes. Please improve.",
	},
};

export const taskUrl = (gid: string) => `https://app.asana.com/0/0/${gid}`;

export function taskGid(input: string): string | undefined {
	if (!/^https:\/\/app\.asana\.com\/\S+$/.test(input)) return undefined;
	return (
		input.match(/\/task\/(\d+)/)?.[1] ??
		input.match(/\/(\d+)(?:\/f)?\/?(?:\?.*)?$/)?.[1]
	);
}

const Task = z.object({
	data: z.object({ name: z.string(), notes: z.string() }),
});

// An Asana task URL is replaced by the task's name and description; any other text is the ticket itself.
// The demo tasks above resolve locally (the web app offers them); every other task comes from the Asana API.
export async function ticketText(
	input: string,
	env: Record<string, string | undefined> = process.env,
	fetcher: typeof fetch = fetch,
): Promise<string> {
	const gid = taskGid(input.trim());
	if (!gid) return input;
	const demo = MOCK_TASKS[gid];
	if (demo) return `${demo.name}\n\n${demo.notes}`;
	if (!env.ASANA_TOKEN)
		throw new Error(
			"Set ASANA_TOKEN (an Asana personal access token) in .env, or paste the ticket text.",
		);
	const res = await fetcher(
		`https://app.asana.com/api/1.0/tasks/${gid}?opt_fields=name,notes`,
		{
			headers: { authorization: `Bearer ${env.ASANA_TOKEN}` },
			// A stalled connection would hold the triage, and the web app's reply, forever.
			signal: AbortSignal.timeout(15_000),
		},
	).catch((e) => {
		throw new Error(
			`Could not reach Asana for task ${gid}: ${e instanceof Error ? e.message : e}. Paste the ticket text instead.`,
		);
	});
	if (!res.ok)
		throw new Error(
			`Asana answered ${res.status} for task ${gid}: check that ASANA_TOKEN is valid and its user can see the task, or paste the ticket text.`,
		);
	const task = Task.safeParse(await res.json().catch(() => undefined));
	if (!task.success)
		throw new Error(`Asana sent no name and notes for task ${gid}.`);
	return `${task.data.data.name}\n\n${task.data.data.notes}`;
}
