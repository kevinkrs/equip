import { createServerFn } from "@tanstack/react-start";
import { handoffOf } from "#/executor/handoff";

// The "Copy for Claude Code" button: the same command orca triage --handoff prints, built on the server.
export const getHandoff = createServerFn({ method: "POST" })
	.validator((setup: unknown) => setup)
	.handler(({ data }) => handoffOf(data));
