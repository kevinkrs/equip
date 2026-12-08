import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { docker, must } from "./sh";
import { dockerfileOf, type Task } from "./task";

/** Resource caps for every bench container. */
export const LIMITS = ["--memory", "4g", "--pids-limit", "1024"];
const AGENT_DOCKERFILE = fileURLToPath(
	new URL("images/agent/Dockerfile", import.meta.url),
);

export const platform = (t: Task) =>
	t.source === "swe-rebench" ? ["--platform", "linux/amd64"] : [];

/** Builds the Actual or wagtail image or pulls the SWE-rebench one, unless it is already local. */
export const ensureImage = (t: Task) => {
	if (!docker(["image", "inspect", t.image]).code) return;
	console.error(`${t.id}: getting image ${t.image}`);
	if (t.source === "swe-rebench")
		must(["docker", "pull", "-q", ...platform(t), t.image]);
	else
		must(
			[
				"docker",
				"build",
				"-q",
				"-t",
				t.image,
				"--build-arg",
				`BASE_COMMIT=${t.base_commit}`,
				"-",
			],
			readFileSync(dockerfileOf(t.source), "utf8"),
		);
};

const inspect = (image: string) =>
	JSON.parse(must(["docker", "image", "inspect", image]))[0] as {
		Id: string;
		RepoDigests: string[];
		Config: { WorkingDir: string };
	};

/** The task image plus the agent layer, tagged by base image id and Dockerfile hash. Builds need the network. */
export const agentImage = (t: Task) => {
	ensureImage(t);
	const base = inspect(t.image);
	const dockerfile = readFileSync(AGENT_DOCKERFILE, "utf8");
	const hash = createHash("sha256").update(dockerfile).digest("hex");
	const tag = `orca-bench/agent:${base.Id.slice(7, 19)}-${hash.slice(0, 12)}`;
	if (docker(["image", "inspect", tag]).code) {
		console.error(`${t.id}: building ${tag}`);
		must(
			[
				"docker",
				"build",
				"-q",
				...platform(t),
				"-t",
				tag,
				"--build-arg",
				`BASE=${t.image}`,
				"-",
			],
			dockerfile,
		);
	}
	const agent = inspect(tag);
	return {
		tag,
		cwd: agent.Config.WorkingDir,
		cli_version: must([
			"docker",
			"run",
			"--rm",
			"--network",
			"none",
			...platform(t),
			"--entrypoint",
			"claude",
			tag,
			"--version",
		]).trim(),
		images: {
			base: { ref: t.image, id: base.Id, repo_digests: base.RepoDigests },
			agent: { ref: tag, id: agent.Id },
		},
	};
};
export type Image = ReturnType<typeof agentImage>;
