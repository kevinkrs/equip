# Task image for wagtail/wagtail at one base commit. Built without a context:
#   docker build -t orca-bench/wagtail:<base12>-<Dockerfile sha256 12> --build-arg BASE_COMMIT=<base> - < Dockerfile
# This is the only step with network access; test runs use --network none.
FROM python:3.12
# The clone layer has no build arg, so every task image shares it.
RUN git clone --filter=blob:none https://github.com/wagtail/wagtail /repo
WORKDIR /repo
ARG BASE_COMMIT
# The venv sits outside /repo, so the agent layer's chown skips it. The install's leftovers
# (wagtail.egg-info) are excluded, so they never enter a model patch; the tree must be clean.
RUN git fetch -q origin "$BASE_COMMIT" \
	&& git checkout -q "$BASE_COMMIT" \
	&& python -m venv /venv \
	&& /venv/bin/pip install -q -e '.[testing]' \
	&& rm -rf /root/.cache/pip \
	&& git ls-files --others --exclude-standard >> .git/info/exclude \
	&& test -z "$(git status --porcelain)"
ENV PATH=/venv/bin:$PATH
