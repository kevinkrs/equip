---
description: Triage a ticket with Orca, show the agent setup it needs, and run it in this session after you confirm
argument-hint: <Asana link or ticket text>
disable-model-invocation: true
---
Run Orca on this ticket. Follow the steps in order.

<ticket>
$ARGUMENTS
</ticket>

1. Write the ticket text above, exactly as given, to a new file in the system temp directory with the Write tool. Never put the ticket text into a shell command.
2. From the repository root, run `orca triage --plugin --quiet - < <that file>` with the Bash tool. It prints a JSON plan. If it exits with an error, show the user its last lines and stop.
3. Show the user the plan's `summary` as it is. Ask with AskUserQuestion whether to run this setup. On any answer but yes, stop.
4. If `clarify` is true: read the ticket in `worker.prompt`, list your open questions about it, and wait for the user's answers. Add them to the end of `worker.prompt`, under the line "Answers from the ticket's author:".
5. Start the `orca:worker` agent with the Agent tool. Pass `worker.model` as its model and `worker.prompt` as its prompt, unchanged.
6. If `reviewer` is not null, when the worker is done:
   1. Run `git status --short` and `git diff`.
   2. Start the `orca:reviewer` agent with `reviewer.model` as its model. Its prompt is `reviewer.prompt`, followed by both outputs.
   3. If it asks for changes, start `orca:worker` again with `worker.prompt`, followed by the reviewer's findings. Then review again.
   4. Stop after 2 review rounds, and list what is still open.
7. Report the worker's line for each package and the review result. Don't change code yourself; the agents do that.
