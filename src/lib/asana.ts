// Mocked Asana: these stand in for real tasks, keyed by task id.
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

// An Asana task URL is replaced by the task's name and description; any other text is the ticket itself.
export async function ticketText(input: string): Promise<string> {
	const gid = taskGid(input.trim());
	if (!gid) return input;
	const task = MOCK_TASKS[gid];
	if (!task) throw new Error(`No mock Asana task with id ${gid}`);
	return `${task.name}\n\n${task.notes}`;
}
