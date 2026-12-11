import { spawnSync } from "node:child_process";

const claude = (...args: string[]) => {
	const r = spawnSync("claude", args, { stdio: "inherit" });
	return { ...r, command: `claude ${args.join(" ")}` };
};

/** equip install: adds the equip marketplace and installs the plugin with the user's own claude. */
export function installCommand() {
	const failed = (r: ReturnType<typeof claude>) => {
		console.error(
			(r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
				? "Equip needs Claude Code, and `claude` is not on your PATH. Install it (https://code.claude.com/docs/en/setup), then run this again."
				: `${r.command} failed (${r.error?.message ?? `exit ${r.status}`}).`,
		);
		return 1;
	};
	const add = claude("plugin", "marketplace", "add", "kevinkrs/equip");
	if (add.error) return failed(add);
	// On a re-run the marketplace already exists and add can fail; updating it then is what a re-run should do.
	if (add.status !== 0) {
		const update = claude("plugin", "marketplace", "update", "equip");
		if (update.status !== 0) return failed(update);
	}
	const install = claude("plugin", "install", "equip@equip");
	if (install.status !== 0) return failed(install);
	console.log(
		"Equip is installed. Start Claude Code in your repo and run: /equip <ticket link or text>",
	);
	return 0;
}
