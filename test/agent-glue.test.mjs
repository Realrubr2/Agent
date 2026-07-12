import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main, parseCommand, extractPlanMetadata, extractSessionMetadata, stripMarkers } from "../src/agent-glue.mjs";

test("parseCommand keeps slash command compatibility", () => {
  assert.deepEqual(parseCommand("/agent plan"), {
    tool: "agent",
    action: "plan",
    remainder: "",
  });
  assert.deepEqual(parseCommand("/opencode improve tighten tests"), {
    tool: "opencode",
    action: "improve",
    remainder: "tighten tests",
  });
  assert.equal(parseCommand("hello"), null);
});

test("marker helpers parse and strip hidden metadata", () => {
  const body = [
    "## Plan",
    "",
    "Ship it.",
    "",
    '<!-- agent-plan:{"plan_id":"p1"} -->',
    '<!-- agent-session:{"omnigent_session_id":"sess_123"} -->',
  ].join("\n");

  assert.deepEqual(extractPlanMetadata(body), { plan_id: "p1" });
  assert.deepEqual(extractSessionMetadata(body), { omnigent_session_id: "sess_123" });
  assert.equal(stripMarkers(body), "## Plan\n\nShip it.");
});

test("require-env enforces Omnigent and GitHub credentials", async () => {
  const harness = createHarness({
    event: sampleIssueEvent({ body: "/agent plan" }),
    env: {
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      OMNIGENT_BASE_URL: "",
      OMNIGENT_AUTH_TOKEN: "",
      LANGFUSE_PUBLIC_KEY: "pk",
      LANGFUSE_SECRET_KEY: "",
    },
  });

  await assert.rejects(
    () => main(["require-env"], harness.options),
    /OMNIGENT_BASE_URL, OMNIGENT_AUTH_TOKEN, GITHUB_TOKEN or GH_TOKEN, LANGFUSE_SECRET_KEY/,
  );
});

test("plan flow creates a session, writes plan.md, and posts markers", async () => {
  const comments = [];
  let omnigentRequest = null;
  const harness = createHarness({
    event: sampleIssueEvent({ body: "/agent plan" }),
    fetch: async (url, init) => {
      omnigentRequest = JSON.parse(init.body);
      return jsonResponse({
        sessionId: "sess_plan_1",
        planMarkdown: "## Summary\n\nImplement it.",
      });
    },
    gh(command, args) {
      if (args[0] === "issue" && args[1] === "comment") {
        comments.push(args.at(-1));
      }
      return "";
    },
  });

  const prepared = await main(["prepare-plan"], harness.options);
  const planned = await main(["run-plan"], harness.options);
  await main(["post-plan"], {
    ...harness.options,
    env: {
      ...harness.options.env,
      PLAN_ID: prepared.planId,
      OMNIGENT_SESSION_ID: planned.omnigentSessionId,
    },
  });

  assert.equal(planned.omnigentSessionId, "sess_plan_1");
  assert.match(fs.readFileSync(path.join(harness.outDir, "plan.md"), "utf8"), /Implement it/);
  assert.equal(omnigentRequest.action, "plan");
  assert.equal(omnigentRequest.sessionId, null);
  assert.match(comments[0], /agent-plan:/);
  assert.match(comments[0], /agent-session:/);
  assert.match(comments[0], /sess_plan_1/);
});

test("approve flow reuses plan session, builds PR body, and creates PR from remote branch", async () => {
  const calls = [];
  let omnigentRequest = null;
  const planComment = [
    "## Agent Implementation Plan",
    "",
    "Use the latest plan.",
    "",
    '<!-- agent-plan:{"issue":7,"plan_id":"plan_7"} -->',
    '<!-- agent-session:{"issue":7,"plan_id":"plan_7","omnigent_session_id":"sess_impl_7"} -->',
  ].join("\n");
  const harness = createHarness({
    event: sampleIssueEvent({ body: "/agent approve", number: 7, title: "Add feature" }),
    fetch: async (url, init) => {
      omnigentRequest = JSON.parse(init.body);
      return jsonResponse({
        sessionId: "sess_impl_7",
        branch: "agent/issue-7-add-feature",
        changed: true,
        commitSha: "abc123",
        verificationMarkdown: "Ran unit tests.",
      });
    },
    gh(command, args) {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/acme/app/issues/7/comments") {
        return JSON.stringify([{ body: planComment }]);
      }
      if (args[0] === "api" && args[1].startsWith("repos/acme/app/pulls?")) {
        return JSON.stringify([]);
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/pulls" && args[2] === "--method") {
        return JSON.stringify({ number: 21, html_url: "https://github.com/acme/app/pull/21" });
      }
      return "";
    },
  });

  const prepared = await main(["prepare-implement"], harness.options);
  const result = await main(["run-implement"], harness.options);
  await main(["build-pr-body"], {
    ...harness.options,
    env: {
      ...harness.options.env,
      PLAN_ID: prepared.planId,
      OMNIGENT_SESSION_ID: result.omnigentSessionId,
    },
  });
  const pr = await main(["create-pr"], {
    ...harness.options,
    env: {
      ...harness.options.env,
      BRANCH: result.branch,
      CHANGED: "true",
    },
  });

  assert.equal(omnigentRequest.action, "approve");
  assert.equal(omnigentRequest.sessionId, "sess_impl_7");
  assert.equal(omnigentRequest.preferredBranch, prepared.preferredBranch);
  assert.match(fs.readFileSync(path.join(harness.outDir, "pr-body.md"), "utf8"), /agent-session:/);
  assert.equal(pr.pullRequestUrl, "https://github.com/acme/app/pull/21");
  assert.ok(calls.some((args) => args[0] === "api" && args[1] === "repos/acme/app/pulls"));
});

test("follow-up flow reuses the PR session marker", async () => {
  let omnigentRequest = null;
  const comments = [];
  const harness = createHarness({
    event: samplePrEvent({ body: "/agent improve tighten the copy", number: 12, title: "Improve copy" }),
    fetch: async (url, init) => {
      omnigentRequest = JSON.parse(init.body);
      return jsonResponse({
        sessionId: "sess_pr_12",
        branch: "agent/issue-7-add-feature",
        changed: true,
        commitSha: "def456",
        verificationMarkdown: "Ran targeted checks.",
      });
    },
    gh(command, args) {
      if (args[0] === "api" && args[1] === "repos/acme/app/pulls/12") {
        return JSON.stringify({
          number: 12,
          title: "Improve copy",
          body: [
            "PR body",
            "",
            '<!-- agent-session:{"issue":7,"plan_id":"plan_7","omnigent_session_id":"sess_pr_12"} -->',
          ].join("\n"),
          html_url: "https://github.com/acme/app/pull/12",
          head: { ref: "agent/issue-7-add-feature", repo: { full_name: "acme/app" } },
          base: { ref: "main" },
        });
      }
      if (args[0] === "issue" && args[1] === "comment") {
        comments.push(args.at(-1));
      }
      return "";
    },
  });

  await main(["prepare-followup"], harness.options);
  const result = await main(["run-followup"], harness.options);
  await main(["post-followup"], {
    ...harness.options,
    env: {
      ...harness.options.env,
      CHANGED: String(result.changed),
    },
  });

  assert.equal(omnigentRequest.action, "improve");
  assert.equal(omnigentRequest.sessionId, "sess_pr_12");
  assert.equal(omnigentRequest.preferredBranch, "agent/issue-7-add-feature");
  assert.match(comments[0], /Updated this PR from the follow-up request/);
});

test("Omnigent failures surface before PR creation", async () => {
  const planComment = [
    "## Agent Implementation Plan",
    "",
    "Use the latest plan.",
    "",
    '<!-- agent-plan:{"issue":7,"plan_id":"plan_7"} -->',
    '<!-- agent-session:{"issue":7,"plan_id":"plan_7","omnigent_session_id":"sess_impl_7"} -->',
  ].join("\n");
  const harness = createHarness({
    event: sampleIssueEvent({ body: "/agent approve", number: 7, title: "Add feature" }),
    fetch: async () => jsonResponse({ error: "boom" }, 500),
    gh(command, args) {
      if (args[0] === "api" && args[1] === "repos/acme/app/issues/7/comments") {
        return JSON.stringify([{ body: planComment }]);
      }
      return "";
    },
  });

  await main(["prepare-implement"], harness.options);
  await assert.rejects(() => main(["run-implement"], harness.options), /Omnigent request failed/);
});

test("untrusted actors are rejected before Omnigent is called", async () => {
  const harness = createHarness({
    event: sampleIssueEvent({ body: "/agent plan", association: "NONE" }),
  });

  await assert.rejects(() => main(["prepare-plan"], harness.options), /is not allowed to run the agent/);
});

test("reusable workflows keep triggers while removing Opencode runner steps", () => {
  const plan = fs.readFileSync(path.resolve(".github/workflows/reusable-plan.yml"), "utf8");
  const implement = fs.readFileSync(path.resolve(".github/workflows/reusable-implement.yml"), "utf8");
  const followup = fs.readFileSync(path.resolve(".github/workflows/reusable-pr-followup.yml"), "utf8");

  assert.match(plan, /\/agent plan/);
  assert.match(plan, /\/opencode plan/);
  assert.match(implement, /\/agent approve/);
  assert.match(implement, /\/opencode approve/);
  assert.match(followup, /\/agent improve/);
  assert.match(followup, /\/opencode improve/);
  assert.doesNotMatch(`${plan}\n${implement}\n${followup}`, /anomalyco\/opencode\/github@latest/);
});

function createHarness({ event, env = {}, fetch, gh }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-glue-test-"));
  const repoRoot = path.join(root, "repo");
  const agentRoot = path.join(repoRoot, ".agent");
  const outDir = path.join(agentRoot, "out");
  fs.mkdirSync(path.join(agentRoot, "skills", "code-review"), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, "omnigent-agent"), { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(agentRoot, "skills", "code-review", "SKILL.md"), "review skill\n");
  fs.writeFileSync(path.join(agentRoot, "omnigent-agent", "agent.yaml"), "name: test\n");
  fs.writeFileSync(path.join(agentRoot, "omnigent-agent", "instructions.md"), "Do the work.\n");

  const eventPath = path.join(root, "event.json");
  const outputPath = path.join(root, "github-output.txt");
  fs.writeFileSync(eventPath, `${JSON.stringify(event, null, 2)}\n`);
  fs.writeFileSync(outputPath, "");

  return {
    outDir,
    options: {
      agentRoot,
      repoRoot,
      outDir,
      fetch,
      execFileSync: createGhStub(gh),
      env: {
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_WORKFLOW: "Agent",
        GITHUB_TOKEN: "ghs_test",
        GH_TOKEN: "ghs_test",
        OMNIGENT_BASE_URL: "https://omnigent.example",
        OMNIGENT_AUTH_TOKEN: "omnigent-token",
        LANGFUSE_PUBLIC_KEY: "langfuse-public",
        LANGFUSE_SECRET_KEY: "langfuse-secret",
        AGENT_ALLOWED_ASSOCIATIONS: "OWNER,MEMBER,COLLABORATOR",
        provider_model: "openrouter/z-ai/glm-4.7-flash",
        ...env,
      },
    },
  };
}

function createGhStub(handler = () => "") {
  return (command, args, options) => {
    assert.equal(command, "gh");
    const result = handler(command, args, options);
    return typeof result === "string" ? result : JSON.stringify(result);
  };
}

function sampleIssueEvent({ body, number = 5, title = "Issue title", association = "OWNER" }) {
  return {
    comment: {
      id: 10,
      body,
      author_association: association,
      user: { login: "ramon" },
    },
    issue: {
      number,
      title,
      body: "Issue body",
      html_url: `https://github.com/acme/app/issues/${number}`,
      user: { login: "ramon" },
      labels: [],
    },
    repository: {
      full_name: "acme/app",
      clone_url: "https://github.com/acme/app.git",
      default_branch: "main",
    },
  };
}

function samplePrEvent({ body, number = 12, title = "PR title", association = "OWNER" }) {
  return {
    comment: {
      id: 11,
      body,
      author_association: association,
      user: { login: "ramon" },
    },
    issue: {
      number,
      title,
      body: "PR issue body",
      pull_request: { url: `https://api.github.com/repos/acme/app/pulls/${number}` },
      user: { login: "ramon" },
      labels: [],
    },
    repository: {
      full_name: "acme/app",
      clone_url: "https://github.com/acme/app.git",
      default_branch: "main",
    },
  };
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}
