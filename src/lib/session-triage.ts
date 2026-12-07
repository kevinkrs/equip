import { readFileSync } from "node:fs";
import { z } from "zod";
import { pluginPlan } from "#/executor/handoff";
import { assembleSetup } from "./agent";
import { saveSetup } from "./home";
import { loadProfile, profileText } from "./profile";
import { config } from "./settings";
import { Assessment } from "./setup";

// The /orca skill's triage: the user's own session writes the assessment, and the ruleset decides the setup from it.
const INSTRUCTIONS = `You triage a software ticket for the project described in the profile below. Read only: change nothing, and don't solve the ticket.

Before you score it, use everything you can see:
- the ticket's text, comments, attachments and images. A feature that only shows in an image or attachment is part of the ticket;
- the repository's AGENTS.md and CLAUDE.md;
- the code and the existing features the ticket touches.

Score its risk and clarity, name what a mistake could damage, and split it into work packages with their dependencies. Only mark a dependency when a package truly cannot start before another is finished.

Then write one JSON object with these fields:
- "ticket": the ticket's full text, plus a description of what its images and attachments show;
- "link": the ticket's URL, if it has one;
- "model": the model ID you run as, such as claude-sonnet-5-5;
- "assessment": an object that matches the JSON schema at the end.`;

const Input = z.object({
	ticket: z.string().trim().min(1),
	link: z.string().optional(),
	model: z.string().trim().min(1),
	assessment: Assessment,
});

export async function sessionPrompt(root: string) {
	const { profile } = await loadProfile(root);
	return [
		INSTRUCTIONS,
		"",
		"Project profile:",
		profileText(profile),
		"",
		"Assessment JSON schema:",
		JSON.stringify(z.toJSONSchema(Assessment), null, 2),
	].join("\n");
}

export async function sessionSetup(data: unknown, root: string) {
	const input = Input.parse(data);
	const { profile, hash } = await loadProfile(root);
	return assembleSetup(
		input.link ?? input.ticket,
		input.ticket,
		{ name: profile.name, profileHash: hash },
		input.assessment,
		// The session's tokens and time aren't visible to orca.
		{
			// provider:model, like every other model ID in a setup.
			model: input.model.includes(":")
				? input.model
				: `anthropic:${input.model}`,
			harness: "session",
			inputTokens: 0,
			outputTokens: 0,
			seconds: 0,
		},
	);
}

/** orca prompt | orca plan - : exit 2 on bad input, so the skill can fix its JSON and retry. */
export async function sessionCommand(args: string[]) {
	const [command, ...rest] = args;
	if (command === "prompt" && !rest.length) {
		console.log(await sessionPrompt(config.repo));
		return 0;
	}
	if (command !== "plan" || rest.join(" ") !== "-") {
		console.error("Usage: orca prompt | orca plan - < input.json");
		return 2;
	}
	let setup: Awaited<ReturnType<typeof sessionSetup>>;
	try {
		setup = await sessionSetup(
			JSON.parse(readFileSync(0, "utf8")),
			config.repo,
		);
	} catch (e) {
		console.error(
			`Invalid input: ${e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : e}`,
		);
		return 2;
	}
	let code = 0;
	try {
		console.log(JSON.stringify(pluginPlan(setup), null, 2));
	} catch (e) {
		console.error(`No plan: ${e instanceof Error ? e.message : e}`);
		code = 1;
	}
	// A setup that wasn't saved still ran its plan, so this is a warning.
	try {
		console.error(
			`Setup saved: ${saveSetup(JSON.stringify(setup, null, 2), setup.ticket.title, config.repo)}`,
		);
	} catch (e) {
		console.error(
			`Could not save the setup: ${e instanceof Error ? e.message : e}`,
		);
	}
	return code;
}
