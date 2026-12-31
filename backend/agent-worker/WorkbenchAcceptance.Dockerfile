# Supplemental process/Git acceptance image; executed via `docker run --cap-add=LINUX_IMMUTABLE`
# on a real /workspace volume so HEAD immutability (`chattr +i`) is exercised as in production.
ARG WORKBENCH_AGENT_IMAGE=puppyone-cloud-agent:issue-118-process-tests
FROM ${WORKBENCH_AGENT_IMAGE}
# Always test candidate modules, not stale code in a previously built base tag.
COPY *.mjs *.py /opt/puppyone-agent/
COPY providers/docker-recovery.mjs /opt/puppyone-agent/providers/
COPY platform/ /opt/puppyone-agent/platform/
COPY screen/ /opt/puppyone-agent/screen/
COPY git-gate.sh /usr/local/bin/git
RUN chmod 755 /usr/local/bin/git
