import { spawnSync } from "node:child_process";

export type Runner = (
	command: string,
	args: string[],
) => { status: number | null; error?: Error };

const claude: Runner = (command, args) =>
	spawnSync(command, args, { stdio: "inherit" });

/** equip install: adds the equip marketplace and installs the plugin with the user's own claude. */
export function installCommand(
	run: Runner = claude,
	err = console.error,
	say = console.log,
) {
	const fail = (what: string, r: ReturnType<Runner>) => {
		err(`${what} failed (exit ${r.status ?? "none"}).`);
		return 1;
	};
	const add = run("claude", ["plugin", "marketplace", "add", "kevinkrs/equip"]);
	if ((add.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		err(
			"Equip needs Claude Code, and `claude` is not on your PATH. Install it (https://code.claude.com/docs/en/setup), then run this again.",
		);
		return 1;
	}
	if (add.error) {
		err(add.error.message);
		return 1;
	}
	// On a re-run the marketplace already exists and add can fail; updating it then is what a re-run should do.
	if (add.status !== 0) {
		const update = run("claude", ["plugin", "marketplace", "update", "equip"]);
		if (update.status !== 0)
			return fail("claude plugin marketplace add kevinkrs/equip", add);
	}
	const install = run("claude", ["plugin", "install", "equip@equip"]);
	if (install.status !== 0)
		return fail("claude plugin install equip@equip", install);
	say(
		"Equip is installed. Start Claude Code in your repo and run: /equip <ticket link or text>",
	);
	return 0;
}
