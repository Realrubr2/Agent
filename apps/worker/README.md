# Agent Worker Container

This is the disposable worker container used by the webhook orchestrator. It now supports Omnigent-backed remote runs in addition to the legacy local `echo`, `openrouter`, and `opencode` modes. The worker accepts job metadata and persists session/job/transcript state to a local file store.

Run locally:

```bash
mise run worker:dev
```

Run tests:

```bash
mise run worker:test
```

Run Omnigent and Opencode-specific tests:

```bash
node --test apps/worker/test/omnigent-runner.test.mjs
mise run worker:test:opencode
```

Build the container:

```bash
mise run worker:docker:build
```

Run the container smoke suite:

```bash
mise run worker:test:opencode-container
```

Run the container with mounted persistence:

```bash
docker run --rm \
  -e JOB_FILE=/input/job.json \
  -e AGENT_STORE_DIR=/data \
  -v "$PWD/apps/worker/examples:/input:Z" \
  -v "$PWD/.tmp/agent-store:/data:Z" \
  agent-worker:local
```

The local store treats `sessionId` as the continuation key. Starting a new process or container with the same `sessionId` appends another attempt and transcript entries.

For Omnigent mode, the worker sends the versioned `omnigent-agent/` bundle plus bundled `skills/` to the configured `OMNIGENT_BASE_URL` gateway and lets the remote service own clone, branch, commit, and push.

Run the no-provider opencode server check inside the container:

```bash
docker run --rm \
  -e JOB_FILE=/input/job-opencode-server-check.json \
  -e AGENT_STORE_DIR=/data \
  -v "$PWD/apps/worker/examples:/input" \
  -v "$PWD/.tmp/agent-store:/data" \
  agent-worker:local
```
