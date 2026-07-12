import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createRunner } from "../dist/runner/runner-factory.js";
import { OmnigentRunner } from "../dist/runner/omnigent-runner.js";
import { OmnigentClient } from "../dist/services/omnigent-client.js";
import { RepositoryWorkflow } from "../dist/services/repository-workflow.js";
import { runWorker } from "../dist/worker.js";
import { validateJob } from "../dist/job-schema.js";
import { FileAgentStore } from "../dist/storage/file-store.js";

test("job schema applies omnigent defaults", () => {
  const job = validateJob(sampleJob({
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
      timeoutSeconds: 90,
    },
  }));

  assert.equal(job.agent.omnigent.agentName, "build");
  assert.equal(job.agent.omnigent.timeoutSeconds, 90);
  assert.equal(job.agent.langfuse.traceId, "session_demo_001");
});

test("runner factory selects omnigent runner", () => {
  const runner = createRunner(validateJob(sampleJob({
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
    },
  })));

  assert.equal(runner.kind, "omnigent");
});

test("omnigent client sends stable session payload and bundle", async () => {
  let request = null;
  const client = new OmnigentClient({
    baseUrl: "https://omnigent.example",
    authToken: "omnigent-token",
    repoRoot: process.cwd(),
    fetch: async (url, init) => {
      request = JSON.parse(init.body);
      return response({
        sessionId: "session_demo_001",
        planMarkdown: "## Plan\n\nImplement the change.",
      });
    },
  });

  const result = await client.run(validateJob(sampleJob({
    target: {
      action: "plan",
      kind: "issue",
      issueNumber: 123,
      pullRequestNumber: null,
      commentId: 456,
      actor: "ramon",
      triggerText: "/webhook-agent plan",
      planId: "plan_123",
    },
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
      omnigent: {
        apiBaseUrl: "https://omnigent.example",
        timeoutSeconds: 90,
      },
    },
  })));

  assert.equal(result.sessionId, "session_demo_001");
  assert.equal(request.sessionId, "session_demo_001");
  assert.equal(request.action, "plan");
  assert.equal(request.planId, "plan_123");
  assert.ok(request.bundle.fileCount > 0);
  assert.ok(request.bundle.files.some((file) => file.path.endsWith("omnigent-agent/agent.yaml")));
});

test("omnigent runner returns structured metadata", async () => {
  const runner = new OmnigentRunner({
    dependencies: {
      omnigentClient: {
        agentName: "github-issue-agent",
        baseUrl: "https://omnigent.example/",
        async run() {
          return {
            sessionId: "session_demo_001",
            verificationMarkdown: "Ran targeted checks.",
            branch: "agent/issue-123-demo",
            changed: true,
            commitSha: "abc123",
          };
        },
      },
    },
  });

  const result = await runner.run(validateJob(sampleJob({
    jobId: "job_approve_abc123",
    target: {
      action: "approve",
      kind: "issue",
      issueNumber: 123,
      pullRequestNumber: null,
      commentId: 456,
      actor: "ramon",
      triggerText: "/webhook-agent approve",
      planId: "plan_123",
    },
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
    },
  })), { attempt: 2 });

  assert.equal(result.kind, "omnigent");
  assert.equal(result.attempt, 2);
  assert.equal(result.omnigent.sessionId, "session_demo_001");
  assert.equal(result.omnigent.branch, "agent/issue-123-demo");
  assert.match(result.stdout, /branch=agent\/issue-123-demo/);
});

test("repository workflow creates PR from remote omnigent branch and embeds session marker", async () => {
  const storeDir = await tempDir();
  const store = new FileAgentStore(storeDir);
  const calls = [];
  const workflow = new RepositoryWorkflow({
    env: {
      GITHUB_TOKEN: "github_pat_test",
      AGENT_WORKSPACE_DIR: path.join(storeDir, "workspaces"),
    },
    store,
    execFile: async () => ({ stdout: "", stderr: "" }),
    fetch: async (url, options) => {
      calls.push({ url: String(url), method: options.method || "GET", body: options.body });
      return response({ number: 12, html_url: "https://github.com/realrubr2/Server/pull/12" });
    },
  });
  const job = validateJob(sampleJob({
    jobId: "job_approve_abc123",
    target: {
      action: "approve",
      kind: "issue",
      issueNumber: 123,
      pullRequestNumber: null,
      commentId: 456,
      actor: "ramon",
      triggerText: "/webhook-agent approve",
      planId: "plan_123",
    },
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
    },
  }));

  await workflow.prepare(job, { attempt: 1 });
  const result = await workflow.finalize(job, {
    summary: "Ran targeted checks.",
    stdout: "Ran targeted checks.",
    omnigent: {
      sessionId: job.sessionId,
      branch: "agent/issue-123-demo",
      changed: true,
      commitSha: "abc123",
    },
    git: {
      changed: true,
      branch: "agent/issue-123-demo",
      commitSha: "abc123",
    },
  }, { attempt: 1 });

  const prRequest = calls.find((call) => call.url.endsWith("/repos/realrubr2/Server/pulls") && call.method === "POST");
  assert.ok(prRequest);
  assert.match(prRequest.body, /agent-session/);
  assert.equal(result.git.pullRequestNumber, 12);
  assert.match(result.stdout, /pullRequest=https:\/\/github.com\/realrubr2\/Server\/pull\/12/);
});

test("worker omnigent mode stores remote metadata without local git worktree", async () => {
  const storeDir = await tempDir();
  const jobFile = await writeJobFile(storeDir, sampleJob({
    jobId: "job_approve_omnigent_001",
    sessionId: "session_omnigent_001",
    target: {
      action: "approve",
      kind: "issue",
      issueNumber: 123,
      pullRequestNumber: null,
      commentId: 456,
      actor: "ramon",
      triggerText: "/webhook-agent approve",
      planId: "plan_123",
    },
    agent: {
      mode: "omnigent",
      model: "openrouter/test-model",
      omnigent: {
        apiBaseUrl: "https://omnigent.example",
        timeoutSeconds: 90,
      },
      langfuse: {
        enabled: false,
        tags: ["test"],
      },
    },
  }));
  const repositoryWorkflow = new RepositoryWorkflow({
    env: {
      GITHUB_TOKEN: "github_pat_test",
    },
    fetch: async () => response({ number: 12, html_url: "https://github.com/realrubr2/Server/pull/12" }),
  });

  const result = await runWorker({
    JOB_FILE: jobFile,
    AGENT_STORE_DIR: storeDir,
    OMNIGENT_AUTH_TOKEN: "omnigent-token",
  }, {
    repositoryWorkflow,
    omnigentClient: {
      agentName: "github-issue-agent",
      baseUrl: "https://omnigent.example/",
      async run() {
        return {
          sessionId: "session_omnigent_001",
          verificationMarkdown: "Ran targeted checks.",
          branch: "agent/issue-123-demo",
          changed: true,
          commitSha: "abc123",
        };
      },
    },
  });

  const session = await readJson(path.join(storeDir, "sessions", "session_omnigent_001.json"));
  const transcript = await readJsonl(path.join(storeDir, "transcripts", "session_omnigent_001.jsonl"));

  assert.equal(result.status, "succeeded");
  assert.equal(session.omnigent.sessionId, "session_omnigent_001");
  assert.equal(session.lastResult.git.pullRequestNumber, 12);
  assert.ok(transcript.some((entry) => entry.type === "omnigent_session_bound"));
});

async function tempDir() {
  return await fs.mkdtemp(path.join("/tmp", "agent-worker-omnigent-test-"));
}

async function writeJobFile(storeDir, value, name = "job.json") {
  const inputDir = path.join(storeDir, "input");
  await fs.mkdir(inputDir, { recursive: true });
  const filePath = path.join(inputDir, name);
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return filePath;
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function readJsonl(filePath) {
  const content = await fs.readFile(filePath, "utf8");
  return content.trim().split("\n").map((line) => JSON.parse(line));
}

function sampleJob(overrides = {}) {
  const agent = {
    mode: "echo",
    model: "local/echo",
    timeoutSeconds: 60,
    ...(overrides.agent || {}),
  };

  return {
    jobId: "job_local_001",
    sessionId: "session_demo_001",
    attempt: 1,
    prompt: "Echo this prompt for now.",
    repository: {
      owner: "realrubr2",
      name: "Server",
      fullName: "realrubr2/Server",
      cloneUrl: "https://github.com/realrubr2/Server.git",
      defaultBranch: "main",
    },
    target: {
      action: "run",
      kind: "issue",
      issueNumber: 123,
      pullRequestNumber: null,
      commentId: 456,
      actor: "ramon",
      triggerText: "@agent fix this",
      ...(overrides.target || {}),
    },
    agent,
    ...overrides,
  };
}

function response(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}
