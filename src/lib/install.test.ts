import assert from "node:assert";
import { test } from "node:test";
import { installCommand, type Runner } from "./install";

const runner = (statuses: Record<string, number>, error?: Error) => {
	const calls: string[] = [];
	const run: Runner = (command, args) => {
		calls.push([command, ...args].join(" "));
		return { status: error ? null : (statuses[args[2]] ?? 0), error };
	};
	return { run, calls };
};
const quiet = () => {};

test("install adds the marketplace, then installs equip@equip", () => {
	const { run, calls } = runner({});
	assert.equal(installCommand(run, quiet, quiet), 0);
	assert.deepStrictEqual(calls, [
		"claude plugin marketplace add kevinkrs/equip",
		"claude plugin install equip@equip",
	]);
});

test("a re-run whose add fails updates the marketplace and still installs", () => {
	const { run, calls } = runner({ add: 1 });
	assert.equal(installCommand(run, quiet, quiet), 0);
	assert.deepStrictEqual(calls, [
		"claude plugin marketplace add kevinkrs/equip",
		"claude plugin marketplace update equip",
		"claude plugin install equip@equip",
	]);
});

test("add and update both failing stops before the install", () => {
	const { run, calls } = runner({ add: 1, update: 1 });
	const errors: string[] = [];
	assert.equal(
		installCommand(run, (m) => errors.push(m), quiet),
		1,
	);
	assert.equal(calls.length, 2);
	assert.match(errors[0], /marketplace add kevinkrs\/equip failed \(exit 1\)/);
});

test("a failed install exits 1", () => {
	const { run } = runner({ "equip@equip": 3 });
	assert.equal(installCommand(run, quiet, quiet), 1);
});

test("without claude on PATH, it names Claude Code and exits 1", () => {
	const missing = Object.assign(new Error("spawnSync claude ENOENT"), {
		code: "ENOENT",
	});
	const { run, calls } = runner({}, missing);
	const errors: string[] = [];
	assert.equal(
		installCommand(run, (m) => errors.push(m), quiet),
		1,
	);
	assert.equal(calls.length, 1);
	assert.match(errors[0], /needs Claude Code.*code\.claude\.com/);
});
