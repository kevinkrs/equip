import assert from "node:assert";
import { test } from "node:test";
import { taskGid, taskUrl, ticketText } from "./asana";

test("taskGid reads the task id from Asana URLs only", () => {
	assert.equal(taskGid("https://app.asana.com/0/111/222"), "222");
	assert.equal(taskGid("https://app.asana.com/0/111/222/f"), "222");
	assert.equal(
		taskGid("https://app.asana.com/1/9/project/111/task/222?focus=true"),
		"222",
	);
	assert.equal(taskGid("Fix the typo on the pricing page"), undefined);
	assert.equal(taskGid("https://example.com/0/111/222"), undefined);
});

test("ticketText resolves mock task URLs and passes plain text through", async () => {
	assert.match(
		await ticketText(taskUrl("1003")),
		/^Introduce Plus subscription/,
	);
	assert.equal(await ticketText("plain ticket"), "plain ticket");
	await assert.rejects(ticketText(taskUrl("9999")), /No mock Asana task/);
});
