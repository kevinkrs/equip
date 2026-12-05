import assert from "node:assert";
import { test } from "node:test";
import { sh } from "./sh";

test("a command past its timeout is killed and throws", () => {
	const start = performance.now();
	assert.throws(
		() => sh(["sleep", "5"], undefined, undefined, 0.3),
		/ETIMEDOUT/,
	);
	assert.ok(performance.now() - start < 3000);
});

test("a command that dies by a signal reports the signal", () => {
	const r = sh(["bash", "-c", "kill -INT $$"]);
	assert.equal(r.signal, "SIGINT");
	assert.equal(sh(["true"]).signal, null);
});
