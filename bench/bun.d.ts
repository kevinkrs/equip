// The one Bun API the bench CLI uses. The repo has no @types/bun, and adding one is a dependency change.
declare const Bun: {
	spawn(
		cmd: string[],
		options: { stdin: "ignore" | Blob; stdout: "pipe"; stderr: "pipe" },
	): {
		stdout: ReadableStream<Uint8Array>;
		stderr: ReadableStream<Uint8Array>;
		exited: Promise<number>;
	};
};
