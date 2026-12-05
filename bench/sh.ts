import { spawnSync } from "node:child_process";

/** Runs a command without a shell. env adds to process.env, so a secret passed as `-e NAME` never shows in argv. */
export const sh = (
	cmd: string[],
	input?: string,
	env?: Record<string, string>,
) => {
	const [bin, ...argv] = cmd;
	const r = spawnSync(bin, argv, {
		input,
		encoding: "utf8",
		maxBuffer: 1 << 28,
		env: env && { ...process.env, ...env },
	});
	if (r.error) throw r.error;
	return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
};

export const must = (cmd: string[], input?: string) => {
	const r = sh(cmd, input);
	if (r.code)
		throw new Error(
			`${cmd.slice(0, 3).join(" ")} exited ${r.code}: ${r.err.trim().slice(-2000)}`,
		);
	return r.out;
};

export const docker = (
	args: string[],
	input?: string,
	env?: Record<string, string>,
) => sh(["docker", ...args], input, env);
