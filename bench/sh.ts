import { spawnSync } from "node:child_process";

/**
 * Runs a command without a shell. env adds to process.env, so a secret passed as `-e NAME`
 * never shows in argv. Past `seconds` the command is killed and this throws (ETIMEDOUT).
 */
export const sh = (
	cmd: string[],
	input?: string,
	env?: Record<string, string>,
	seconds?: number,
) => {
	const [bin, ...argv] = cmd;
	const r = spawnSync(bin, argv, {
		input,
		encoding: "utf8",
		maxBuffer: 1 << 28,
		env: env && { ...process.env, ...env },
		timeout: seconds && seconds * 1000,
	});
	if (r.error) throw r.error;
	return {
		out: r.stdout,
		err: r.stderr,
		code: r.status ?? 1,
		signal: r.signal,
	};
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
	seconds?: number,
) => sh(["docker", ...args], input, env, seconds);

// spawnSync blocks the event loop, so a SIGINT handler runs only at the next yield.
export const yieldToSignals = () =>
	new Promise<void>((done) => setImmediate(done));
