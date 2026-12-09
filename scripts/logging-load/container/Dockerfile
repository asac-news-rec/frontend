FROM grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276 AS k6
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
RUN apt-get update && apt-get install -y --no-install-recommends tini util-linux ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
WORKDIR /app
COPY scripts/logging-load/ /app/scripts/logging-load/
COPY scripts/llm-reader-selection.mjs /app/scripts/llm-reader-selection.mjs
RUN chmod 0555 /app/scripts/logging-load/container/entrypoint.sh
ENV K6_NO_USAGE_REPORT=true K6_BIN=/usr/local/bin/k6
USER 1000:1000
# Signal the whole process group, including k6; reap orphaned children.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/scripts/logging-load/container/entrypoint.sh"]
