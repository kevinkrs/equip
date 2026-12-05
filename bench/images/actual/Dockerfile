# Task image for actualbudget/actual at one base commit. Built without a context:
#   docker build -t orca-bench/actual:<base12>-<Dockerfile sha256 12> --build-arg BASE_COMMIT=<base> - < Dockerfile
# This is the only step with network access; test runs use --network none.
FROM node:24.22.1-bookworm
RUN corepack enable && corepack prepare yarn@4.19.0 --activate
# The clone layer has no build arg, so every task image shares it.
RUN git clone --filter=blob:none https://github.com/actualbudget/actual /repo
WORKDIR /repo
ARG BASE_COMMIT
RUN git fetch -q origin "$BASE_COMMIT" \
	&& git checkout -q "$BASE_COMMIT" \
	&& yarn --immutable \
	&& yarn cache clean --all
# Seam for the next slice: a derived image FROM this one adds the pinned Claude Code CLI
# and a non-root `agent` user that owns /repo. Nothing here depends on it.
