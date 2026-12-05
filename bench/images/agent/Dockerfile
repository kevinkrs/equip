# Agent layer on any task image: the pinned Claude Code CLI and a non-root `agent` user
# that owns the repo. Built without a context by bench/run.ts (agentImage):
#   docker build -t orca-bench/agent:<base image id 12>-<Dockerfile sha256 12> --build-arg BASE=<task image> - < Dockerfile
# The npm package's postinstall picks the native binary for the build platform, so this
# stage needs Node and the task image does not: SWE-rebench images ship without it.
ARG BASE
FROM node:24.22.1-bookworm-slim AS cli
RUN npm i -g @anthropic-ai/claude-code@2.1.337 \
	&& cp "$(npm root -g)/@anthropic-ai/claude-code/bin/claude.exe" /claude \
	&& /claude --version

FROM ${BASE}
COPY --from=cli /claude /usr/local/bin/claude
# The run is offline except for the API, and the version is pinned.
ENV DISABLE_AUTOUPDATER=1
# node_modules keeps root as owner, all but its top directory, so the layer does not copy
# gigabytes; the agent can still create caches such as node_modules/.vite.
RUN useradd -m agent \
	&& find . -path '*/node_modules/*' -prune -o -exec chown agent: {} +
