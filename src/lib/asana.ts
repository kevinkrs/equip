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

const hint = (status: number) =>
	status === 401 || status === 403
		? "check ASANA_TOKEN"
		: status === 404
			? "no such task, or the token's user can't see it"
			: status === 429 || status >= 500
				? "Asana is busy or down, try again later"
				: "unexpected answer";

// What went wrong with an Asana request, and the fix when there is one. Never holds the token.
export class AsanaError extends Error {
	constructor(
		readonly what: string,
		readonly fix?: string,
	) {
		super(fix ? `${what}: ${fix}` : what);
	}
}

// One GET on the Asana API.
export async function asanaGet(
	path: string,
	token: string,
	fetcher: typeof fetch = fetch,
): Promise<unknown> {
	const res = await fetcher(`https://app.asana.com/api/1.0${path}`, {
		headers: { authorization: `Bearer ${token}` },
		// A stalled connection would hold the triage, and the web app's reply, forever.
		signal: AbortSignal.timeout(15_000),
		// The bearer token must not follow a redirect to another host.
		redirect: "error",
	}).catch((e) => {
		// Only the error's name: a runtime's message can quote the request's headers, the token included.
		throw new AsanaError(
			`Could not reach Asana (${e instanceof Error ? e.name : "error"})`,
		);
	});
	if (!res.ok)
		throw new AsanaError(`Asana answered ${res.status}`, hint(res.status));
	return res.json().catch(() => undefined);
}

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
	const body = await asanaGet(
		`/tasks/${gid}?opt_fields=name,notes`,
		env.ASANA_TOKEN,
		fetcher,
	).catch((e: AsanaError) => {
		throw new Error(
			e.fix
				? `${e.what} for task ${gid}: ${e.fix}. Or paste the ticket text.`
				: `${e.what} for task ${gid}. Paste the ticket text instead.`,
		);
	});
	const task = Task.safeParse(body);
	if (!task.success)
		throw new Error(`Asana sent no name and notes for task ${gid}.`);
	return `${task.data.data.name}\n\n${task.data.data.notes}`;
}

// Who the token belongs to: init's check that ASANA_TOKEN works, without reading any task.
export async function asanaUser(
	token: string,
	fetcher: typeof fetch = fetch,
): Promise<string> {
	const res = await fetcher(
		"https://app.asana.com/api/1.0/users/me?opt_fields=name",
		{
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(15_000),
		},
	).catch((e) => {
		throw new Error(
			`Could not reach Asana: ${e instanceof Error ? e.message : e}`,
		);
	});
	if (!res.ok) throw new Error(`Asana answered ${res.status}`);
	const body = (await res.json().catch(() => undefined)) as
		| { data?: { name?: unknown } }
		| undefined;
	return typeof body?.data?.name === "string" ? body.data.name : "no name";
}
