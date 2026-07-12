#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const COMMAND_PATTERN = /\/(agent|opencode)\s+(plan|approve|improve)\b([\s\S]*)?/i;
const PLAN_MARKER = "<!-- agent-plan:";
const SESSION_MARKER = "<!-- agent-session:";
const OMNIGENT_RUN_PATH = "/api/github-agent/runs";
const REQUIRED_SKILLS = [
  "mise-typescript-starter for new TypeScript project creation and implementation work",
  "code-review for pull request review, review feedback, and maintainability passes",
  "control-ui for frontend verification, browser checks, and screenshots",
];

const MODULE_FILE = fileURLToPath(import.meta.url);
const DEFAULT_AGENT_ROOT = path.resolve(path.dirname(MODULE_FILE), "..");
const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_AGENT_ROOT, "..");

export async function main(argv = process.argv.slice(2), options = {}) {
  const command = argv[0];
  const ctx = createContext(options);
  ensureOutDir(ctx);

  if (command === "prepare-plan") return preparePlan(ctx);
  if (command === "run-plan") return await runPlan(ctx);
  if (command === "post-plan") return postPlan(ctx);
  if (command === "prepare-implement") return prepareImplement(ctx);
  if (command === "run-implement") return await runImplement(ctx);
  if (command === "build-pr-body") return buildPrBody(ctx);
  if (command === "create-pr") return createPullRequest(ctx);
  if (command === "post-implementation") return postImplementation(ctx);
  if (command === "prepare-followup") return prepareFollowup(ctx);
  if (command === "run-followup") return await runFollowup(ctx);
  if (command === "post-followup") return postFollowup(ctx);
  if (command === "require-env") return requireEnv(ctx);
  if (command === "trace") return await trace(ctx, argv[1] ?? "unknown", argv[2] ?? "ok");

  throw new Error(`Unknown command: ${command}`);
}

function createContext(options = {}) {
  const agentRoot = path.resolve(options.agentRoot || DEFAULT_AGENT_ROOT);
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const outDir = path.resolve(options.outDir || path.join(agentRoot, "out"));
  return {
    agentRoot,
    repoRoot,
    outDir,
    outDirRelative: path.relative(repoRoot, outDir) || "out",
    env: options.env || process.env,
    execFileSync: options.execFileSync || execFileSync,
    fetchImpl: options.fetch || globalThis.fetch?.bind(globalThis),
    now: options.now || Date.now,
  };
}

export function parseCommand(text) {
  const match = COMMAND_PATTERN.exec(text || "");
  if (!match) return null;
  return {
    tool: match[1].toLowerCase(),
    action: match[2].toLowerCase(),
    remainder: (match[3] || "").trim(),
  };
}

export function extractMarker(value, prefix) {
  const escaped = escapeRegex(prefix);
  const match = new RegExp(`${escaped}([\\s\\S]*?)-->`, "g").exec(value || "");
  if (!match) return null;
  return parseJsonMaybe(match[1].trim());
}

export function extractPlanMetadata(value) {
  return extractMarker(value, PLAN_MARKER);
}

export function extractSessionMetadata(value) {
  return extractMarker(value, SESSION_MARKER);
}

export function stripMarkers(value) {
  return String(value || "")
    .replace(/<!-- agent-plan:[\s\S]*?-->/g, "")
    .replace(/<!-- agent-session:[\s\S]*?-->/g, "")
    .trim();
}

function preparePlan(ctx) {
  const event = readEvent(ctx);
  assertTrusted(ctx, event);
  const issue = event.issue;
  assertIssue(issue, "plan");

  const sourceText = event.comment?.body ?? issue.body ?? "";
  const parsed = parseCommand(sourceText);
  if (!parsed || parsed.action !== "plan") {
    throw new Error("No /agent plan or /opencode plan command found.");
  }

  const planId = idFrom(`${issue.number}:${ctx.env.GITHUB_RUN_ID}:${ctx.now()}`).slice(0, 12);
  const requester = event.comment?.user?.login ?? issue.user?.login ?? "unknown";
  const prompt = [
    "You are the planning phase of a GitHub issue-to-PR coding agent.",
    "",
    "Analyze the repository and the issue below. Produce an implementation plan only.",
    `Do not modify tracked source files. Write the final plan to ${outputPath(ctx, "plan.md")}.`,
    "",
    "Required skills for this agent run:",
    skillLines(),
    "",
    "The plan must include:",
    "- Summary",
    "- Implementation changes",
    "- Verification plan",
    "- Risks or assumptions",
    "",
    `Repository: ${ctx.env.GITHUB_REPOSITORY}`,
    `Issue: #${issue.number} ${issue.title}`,
    `Requester: ${requester}`,
    "",
    "Issue body:",
    fenced(issue.body ?? ""),
    "",
    event.comment ? `Planning comment:\n${fenced(event.comment.body ?? "")}` : "",
  ].filter(Boolean).join("\n");

  const context = {
    issueNumber: issue.number,
    planId,
    trigger: parsed,
  };

  writeFile(ctx, "plan-prompt.md", prompt);
  writeJsonFile(ctx, "plan-context.json", context);
  setOutput(ctx, "prompt", prompt);
  setOutput(ctx, "issue_number", String(issue.number));
  setOutput(ctx, "plan_id", planId);
  return context;
}

async function runPlan(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "run plan");
  const prompt = readRequired(ctx, "plan-prompt.md");
  const context = readJsonRequired(ctx, "plan-context.json");
  const parsed = parseCommand(event.comment?.body ?? issue.body ?? "") || { action: "plan", remainder: "" };

  const result = await runOmnigentAction(ctx, {
    action: "plan",
    prompt,
    event,
    issue,
    command: parsed,
    planId: context.planId,
  });

  writeFile(ctx, "plan.md", result.planMarkdown);
  writeJsonFile(ctx, "plan-result.json", result);
  setOutput(ctx, "omnigent_session_id", result.omnigentSessionId);
  return result;
}

function postPlan(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "post plan");

  const plan = readOptional(ctx, "plan.md") || "Agent run finished, but no plan file was produced. Please rerun `/agent plan`.";
  const context = readJsonOptional(ctx, "plan-context.json") || {};
  const planId = ctx.env.PLAN_ID || context.planId || idFrom(`${issue.number}:${ctx.env.GITHUB_RUN_ID}`).slice(0, 12);
  const omnigentSessionId = ctx.env.OMNIGENT_SESSION_ID || readJsonOptional(ctx, "plan-result.json")?.omnigentSessionId || "";
  if (!omnigentSessionId) {
    throw new Error("OMNIGENT_SESSION_ID is required to post the plan comment.");
  }

  const body = [
    "## Agent Implementation Plan",
    "",
    plan.trim(),
    "",
    "Approve with `/agent approve` when you want me to implement this.",
    "",
    marker(PLAN_MARKER, {
      issue: issue.number,
      plan_id: planId,
      run_id: ctx.env.GITHUB_RUN_ID,
      run_attempt: ctx.env.GITHUB_RUN_ATTEMPT,
    }),
    marker(SESSION_MARKER, {
      issue: issue.number,
      plan_id: planId,
      omnigent_session_id: omnigentSessionId,
    }),
  ].join("\n");

  gh(ctx, "issue", "comment", String(issue.number), "--body", body);
  ensureLabels(ctx, issue.number, ["agent/planned", "agent/waiting-approval"]);
  return { planId, omnigentSessionId };
}

function prepareImplement(ctx) {
  const event = readEvent(ctx);
  assertTrusted(ctx, event);
  const issue = event.issue;
  assertIssue(issue, "implementation");

  const parsed = parseCommand(event.comment?.body ?? "");
  if (!parsed || parsed.action !== "approve") {
    throw new Error("No /agent approve or /opencode approve command found.");
  }

  const currentLabels = (issue.labels || []).map((label) => typeof label === "string" ? label : label.name);
  if (currentLabels.includes("agent/in-progress")) {
    throw new Error("This issue already has an agent implementation in progress.");
  }

  const latestPlan = latestPlanComment(ctx, issue.number);
  ensureLabels(ctx, issue.number, ["agent/in-progress"]);

  const preferredBranch = `agent/issue-${issue.number}-${slug(issue.title).slice(0, 42)}`;
  const prompt = [
    "You are the implementation phase of a GitHub issue-to-PR coding agent.",
    "",
    "Implement the approved plan for this issue. Keep changes focused and avoid unrelated refactors.",
    `Write a concise verification summary to ${outputPath(ctx, "verification.md")} before finishing.`,
    "",
    "Required skills for this agent run:",
    skillLines(),
    "",
    `Repository: ${ctx.env.GITHUB_REPOSITORY}`,
    `Issue: #${issue.number} ${issue.title}`,
    "",
    "Issue body:",
    fenced(issue.body ?? ""),
    "",
    "Approved plan:",
    fenced(latestPlan.planText),
    "",
    "Approval comment:",
    fenced(event.comment?.body ?? ""),
  ].join("\n");

  const context = {
    issueNumber: issue.number,
    planId: latestPlan.planMeta?.plan_id || latestPlan.sessionMeta?.plan_id || "",
    omnigentSessionId: latestPlan.sessionMeta?.omnigent_session_id || "",
    preferredBranch,
    trigger: parsed,
  };
  if (!context.omnigentSessionId) {
    throw new Error("Latest plan comment did not include an Omnigent session marker.");
  }

  writeFile(ctx, "implement-prompt.md", prompt);
  writeJsonFile(ctx, "implement-context.json", context);
  setOutput(ctx, "prompt", prompt);
  setOutput(ctx, "issue_number", String(issue.number));
  setOutput(ctx, "plan_id", context.planId);
  setOutput(ctx, "branch", preferredBranch);
  setOutput(ctx, "omnigent_session_id", context.omnigentSessionId);
  return context;
}

async function runImplement(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "run implementation");
  const prompt = readRequired(ctx, "implement-prompt.md");
  const context = readJsonRequired(ctx, "implement-context.json");
  const parsed = parseCommand(event.comment?.body ?? "") || { action: "approve", remainder: "" };

  const result = await runOmnigentAction(ctx, {
    action: "approve",
    prompt,
    event,
    issue,
    command: parsed,
    planId: context.planId,
    omnigentSessionId: context.omnigentSessionId,
    preferredBranch: context.preferredBranch,
  });

  writeFile(ctx, "verification.md", result.verificationMarkdown);
  writeJsonFile(ctx, "implement-result.json", result);
  setOutput(ctx, "omnigent_session_id", result.omnigentSessionId);
  setOutput(ctx, "branch", result.branch || context.preferredBranch);
  setOutput(ctx, "changed", String(result.changed));
  setOutput(ctx, "commit_sha", result.commitSha || "");
  return result;
}

function buildPrBody(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "PR body");
  const verification = readOptional(ctx, "verification.md") || "Verification summary was not produced by the agent.";
  const implementContext = readJsonOptional(ctx, "implement-context.json") || {};
  const planId = ctx.env.PLAN_ID || implementContext.planId || "";
  const omnigentSessionId = ctx.env.OMNIGENT_SESSION_ID || readJsonOptional(ctx, "implement-result.json")?.omnigentSessionId || implementContext.omnigentSessionId || "";
  if (!omnigentSessionId) {
    throw new Error("OMNIGENT_SESSION_ID is required to build the PR body.");
  }

  const body = [
    `Closes #${issue.number}`,
    "",
    "## Agent Notes",
    "This pull request was generated after `/agent approve` on the linked issue.",
    "",
    "## Verification",
    verification.trim(),
    "",
    marker(SESSION_MARKER, {
      issue: issue.number,
      plan_id: planId,
      omnigent_session_id: omnigentSessionId,
    }),
  ].join("\n");
  writeFile(ctx, "pr-body.md", body);
  setOutput(ctx, "body_path", path.relative(ctx.repoRoot, path.join(ctx.outDir, "pr-body.md")));
  return { bodyPath: path.join(ctx.outDir, "pr-body.md") };
}

function createPullRequest(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "create pull request");

  const changed = booleanFrom(ctx.env.CHANGED);
  if (!changed) {
    setOutput(ctx, "pull_request_url", "");
    setOutput(ctx, "pull_request_number", "");
    return { changed: false, pullRequestUrl: "", pullRequestNumber: null };
  }

  const branch = ctx.env.BRANCH || readJsonOptional(ctx, "implement-result.json")?.branch || "";
  if (!branch) {
    throw new Error("BRANCH is required to create a pull request.");
  }

  const [owner] = repo(ctx).split("/");
  const defaultBranch = event.repository?.default_branch || "main";
  const title = `Agent implementation for #${issue.number}`;
  const body = readRequired(ctx, "pr-body.md");

  const query = new URLSearchParams({
    state: "open",
    head: `${owner}:${branch}`,
    base: defaultBranch,
  }).toString();
  const existing = ghJson(ctx, "api", `repos/${repo(ctx)}/pulls?${query}`);
  const current = Array.isArray(existing) ? existing[0] : null;
  const pullRequest = current || ghJson(
    ctx,
    "api",
    `repos/${repo(ctx)}/pulls`,
    "--method",
    "POST",
    "-f",
    `title=${title}`,
    "-f",
    `head=${branch}`,
    "-f",
    `base=${defaultBranch}`,
    "-f",
    `body=${body}`,
  );

  setOutput(ctx, "pull_request_url", pullRequest.html_url || "");
  setOutput(ctx, "pull_request_number", String(pullRequest.number || ""));
  return {
    changed: true,
    pullRequestUrl: pullRequest.html_url || "",
    pullRequestNumber: pullRequest.number || null,
  };
}

function postImplementation(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  assertIssue(issue, "implementation status");
  const prUrl = ctx.env.PR_URL || "";
  const verification = readOptional(ctx, "verification.md") || "No verification summary was produced.";
  const changed = ctx.env.CHANGED ? booleanFrom(ctx.env.CHANGED) : null;
  const lines = [
    changed === false ? "Implementation run finished with no remote code changes." : "Implementation run finished.",
    prUrl ? `Pull request: ${prUrl}` : "No pull request URL was reported by the workflow.",
    "",
    "Verification:",
    verification.trim(),
  ];
  gh(ctx, "issue", "comment", String(issue.number), "--body", lines.join("\n"));
  ensureLabels(ctx, issue.number, ["agent/pr-open"]);
  removeLabels(ctx, issue.number, ["agent/waiting-approval", "agent/in-progress"]);
  return { prUrl, changed };
}

function prepareFollowup(ctx) {
  const event = readEvent(ctx);
  assertTrusted(ctx, event);
  const issue = event.issue;
  if (!issue?.pull_request) {
    throw new Error("Follow-up commands only run on pull request comments.");
  }

  const parsed = parseCommand(event.comment?.body ?? "");
  if (!parsed || parsed.action !== "improve") {
    throw new Error("No /agent improve or /opencode improve command found.");
  }

  const pr = ghJson(ctx, "api", `repos/${repo(ctx)}/pulls/${issue.number}`);
  if (pr.head.repo.full_name !== repo(ctx)) {
    throw new Error("Refusing to update a pull request branch from a fork.");
  }

  const sessionMeta = extractSessionMetadata(pr.body || "");
  if (!sessionMeta?.omnigent_session_id) {
    throw new Error("Pull request body does not include an Omnigent session marker.");
  }

  const prompt = [
    "You are updating an existing agent-created pull request based on reviewer feedback.",
    "",
    "Apply only the requested improvement. Keep the PR branch focused.",
    `Run relevant tests/checks and write a concise verification summary to ${outputPath(ctx, "followup-verification.md")}.`,
    "",
    "Required skills for this agent run:",
    skillLines(),
    "",
    `Repository: ${ctx.env.GITHUB_REPOSITORY}`,
    `Pull request: #${issue.number} ${issue.title}`,
    "",
    "Reviewer request:",
    fenced(parsed.remainder || event.comment?.body || ""),
  ].join("\n");

  const context = {
    prNumber: issue.number,
    planId: sessionMeta.plan_id || "",
    omnigentSessionId: sessionMeta.omnigent_session_id,
    headRef: pr.head.ref,
    baseRef: pr.base.ref,
    trigger: parsed,
  };

  writeFile(ctx, "followup-prompt.md", prompt);
  writeJsonFile(ctx, "followup-context.json", context);
  setOutput(ctx, "prompt", prompt);
  setOutput(ctx, "head_ref", pr.head.ref);
  setOutput(ctx, "pr_number", String(issue.number));
  setOutput(ctx, "omnigent_session_id", context.omnigentSessionId);
  return context;
}

async function runFollowup(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  const prompt = readRequired(ctx, "followup-prompt.md");
  const context = readJsonRequired(ctx, "followup-context.json");
  const pr = ghJson(ctx, "api", `repos/${repo(ctx)}/pulls/${issue.number}`);
  const parsed = parseCommand(event.comment?.body ?? "") || { action: "improve", remainder: "" };

  const result = await runOmnigentAction(ctx, {
    action: "improve",
    prompt,
    event,
    issue,
    command: parsed,
    planId: context.planId,
    omnigentSessionId: context.omnigentSessionId,
    preferredBranch: context.headRef,
    pullRequest: {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
      htmlUrl: pr.html_url,
    },
  });

  writeFile(ctx, "followup-verification.md", result.verificationMarkdown);
  writeJsonFile(ctx, "followup-result.json", result);
  setOutput(ctx, "omnigent_session_id", result.omnigentSessionId);
  setOutput(ctx, "branch", result.branch || context.headRef);
  setOutput(ctx, "changed", String(result.changed));
  setOutput(ctx, "commit_sha", result.commitSha || "");
  return result;
}

function postFollowup(ctx) {
  const event = readEvent(ctx);
  const issue = event.issue;
  const verification = readOptional(ctx, "followup-verification.md") || "No verification summary was produced.";
  const changed = ctx.env.CHANGED ? booleanFrom(ctx.env.CHANGED) : null;
  const body = [
    changed === false ? "Follow-up run finished with no remote code changes." : "Updated this PR from the follow-up request.",
    "",
    "Verification:",
    verification.trim(),
  ].join("\n");
  gh(ctx, "issue", "comment", String(issue.number), "--body", body);
  return { changed };
}

function requireEnv(ctx) {
  if (allowMissingSecrets(ctx.env)) {
    console.log("Skipping required credential check for local tests.");
    return { skipped: true };
  }

  const missing = [];
  if (!ctx.env.OMNIGENT_BASE_URL) missing.push("OMNIGENT_BASE_URL");
  if (!ctx.env.OMNIGENT_AUTH_TOKEN) missing.push("OMNIGENT_AUTH_TOKEN");
  if (!ctx.env.GITHUB_TOKEN && !ctx.env.GH_TOKEN) missing.push("GITHUB_TOKEN or GH_TOKEN");
  if (!ctx.env.LANGFUSE_PUBLIC_KEY) missing.push("LANGFUSE_PUBLIC_KEY");
  if (!ctx.env.LANGFUSE_SECRET_KEY) missing.push("LANGFUSE_SECRET_KEY");

  if (missing.length > 0) {
    throw new Error([
      `Missing required agent environment: ${missing.join(", ")}.`,
      "Set AGENT_ALLOW_MISSING_SECRETS=1 only for local tests.",
    ].join(" "));
  }

  console.log("Required agent environment is present.");
  return { skipped: false };
}

async function trace(ctx, stage, status) {
  if (!ctx.env.LANGFUSE_PUBLIC_KEY || !ctx.env.LANGFUSE_SECRET_KEY) {
    console.log("Langfuse secrets not set; skipping trace.");
    return;
  }

  const host = (ctx.env.LANGFUSE_HOST || "https://cloud.langfuse.com").replace(/\/$/, "");
  const now = BigInt(ctx.now()) * 1000000n;
  const ok = ["ok", "success", "succeeded"].includes(String(status).toLowerCase());
  const traceId = idFrom(`${ctx.env.GITHUB_REPOSITORY}:${ctx.env.GITHUB_RUN_ID}:${ctx.env.GITHUB_RUN_ATTEMPT}`);
  const spanId = idFrom(`${stage}:${status}:${ctx.now()}`).slice(0, 16);
  const payload = {
    resourceSpans: [{
      resource: { attributes: otelAttributes({
        "service.name": "github-opencode-agent",
        "deployment.environment": "github-actions",
      }) },
      scopeSpans: [{
        scope: { name: "opencode-agent-glue" },
        spans: [{
          traceId,
          spanId,
          name: `agent.${stage}`,
          kind: 1,
          startTimeUnixNano: String(now - 1000000n),
          endTimeUnixNano: String(now),
          status: { code: ok ? 1 : 2 },
          attributes: otelAttributes({
            "langfuse.trace.name": "GitHub Issue-to-PR Agent",
            "langfuse.session.id": ctx.env.GITHUB_RUN_ID || "local",
            "langfuse.trace.tags": "github-actions,omnigent-agent",
            "github.repository": ctx.env.GITHUB_REPOSITORY || "",
            "github.workflow": ctx.env.GITHUB_WORKFLOW || "",
            "github.run_id": ctx.env.GITHUB_RUN_ID || "",
            "agent.stage": stage,
            "agent.status": status,
          }),
        }],
      }],
    }],
  };

  await postJson(`${host}/api/public/otel/v1/traces`, payload, {
    Authorization: `Basic ${Buffer.from(`${ctx.env.LANGFUSE_PUBLIC_KEY}:${ctx.env.LANGFUSE_SECRET_KEY}`).toString("base64")}`,
  }).catch((error) => {
    console.warn(`Langfuse trace failed: ${error.message}`);
  });
}

async function runOmnigentAction(ctx, options) {
  const raw = await executeOmnigentRequest(ctx, buildOmnigentPayload(ctx, options));
  const result = normalizeOmnigentResult(options.action, raw);
  if (options.action === "plan" && !result.planMarkdown) {
    throw new Error("Omnigent did not return planMarkdown for the plan action.");
  }
  if (options.action !== "plan" && !result.verificationMarkdown) {
    result.verificationMarkdown = "Omnigent did not produce a verification summary.";
  }
  return result;
}

function buildOmnigentPayload(ctx, options) {
  const repository = options.event.repository || {};
  return {
    protocolVersion: 1,
    action: options.action,
    sessionId: options.omnigentSessionId || null,
    agentName: ctx.env.OMNIGENT_AGENT_NAME || "github-issue-agent",
    timeoutSeconds: numberFrom(ctx.env.OMNIGENT_TIMEOUT_SECONDS, 900),
    model: ctx.env.provider_model || null,
    prompt: options.prompt,
    planId: options.planId || null,
    preferredBranch: options.preferredBranch || null,
    repository: {
      fullName: repository.full_name || ctx.env.GITHUB_REPOSITORY || "",
      cloneUrl: repository.clone_url || "",
      defaultBranch: repository.default_branch || "main",
    },
    issue: options.issue ? {
      number: options.issue.number || null,
      title: options.issue.title || "",
      body: options.issue.body || "",
      htmlUrl: options.issue.html_url || "",
    } : null,
    pullRequest: options.pullRequest || null,
    trigger: {
      tool: options.command?.tool || "agent",
      action: options.command?.action || options.action,
      remainder: options.command?.remainder || "",
      actor: options.event.comment?.user?.login || options.issue?.user?.login || "unknown",
      association: options.event.comment?.author_association || options.issue?.author_association || "",
      commentId: options.event.comment?.id || null,
      commentBody: options.event.comment?.body || "",
    },
    github: {
      repository: ctx.env.GITHUB_REPOSITORY || "",
      runId: ctx.env.GITHUB_RUN_ID || "",
      runAttempt: ctx.env.GITHUB_RUN_ATTEMPT || "",
      workflow: ctx.env.GITHUB_WORKFLOW || "",
    },
    bundle: buildOmnigentBundle(ctx),
  };
}

async function executeOmnigentRequest(ctx, payload) {
  if (!ctx.fetchImpl) {
    throw new Error("Global fetch is unavailable in this Node runtime.");
  }

  const url = new URL(OMNIGENT_RUN_PATH, normalizeBaseUrl(ctx.env.OMNIGENT_BASE_URL));
  const response = await ctx.fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${ctx.env.OMNIGENT_AUTH_TOKEN}`,
      "Content-Type": "application/json",
      "X-Omnigent-Agent": ctx.env.OMNIGENT_AGENT_NAME || "github-issue-agent",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(numberFrom(ctx.env.OMNIGENT_TIMEOUT_SECONDS, 900) * 1000),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Omnigent request failed with HTTP ${response.status}: ${body.slice(0, 1000)}`);
  }

  const contentType = String(response.headers.get("content-type") || "");
  if (contentType.includes("text/event-stream")) {
    return await readSseResponse(response);
  }

  const text = await response.text();
  const parsed = parseJsonMaybe(text);
  return parsed ?? { text };
}

async function readSseResponse(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines = [];
  let finalPayload = null;
  const events = [];

  function flushEvent() {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }

    const rawData = dataLines.join("\n");
    const parsed = parseJsonMaybe(rawData);
    const payload = parsed ?? rawData;
    events.push({ event: eventName, data: payload });

    if (eventName === "error") {
      throw new Error(typeof payload === "string" ? payload : payload?.message || "Omnigent SSE error");
    }

    if (looksLikeFinalPayload(payload)) {
      finalPayload = payload.result || payload.output || payload;
    }

    eventName = "message";
    dataLines = [];
  }

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);

      if (line === "") {
        flushEvent();
      } else if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }

      index = buffer.indexOf("\n");
    }
  }

  if (buffer.trim()) {
    dataLines.push(buffer.trim());
  }
  flushEvent();

  if (!finalPayload) {
    throw new Error("Omnigent SSE stream ended without a final result payload.");
  }

  return { ...finalPayload, sseEvents: events };
}

function normalizeOmnigentResult(action, raw) {
  const payload = raw?.result || raw?.output || raw?.data || raw || {};
  const result = {
    raw,
    omnigentSessionId: pickString(
      payload.omnigentSessionId,
      payload.sessionId,
      payload.session_id,
      payload.omnigent_session_id,
      raw?.sessionId,
      raw?.session_id,
    ),
    planMarkdown: pickString(
      payload.planMarkdown,
      payload.plan_markdown,
      payload.plan,
      raw?.planMarkdown,
      raw?.plan_markdown,
      raw?.text,
    ),
    verificationMarkdown: pickString(
      payload.verificationMarkdown,
      payload.verification_markdown,
      payload.verification,
      payload.summary,
      raw?.verificationMarkdown,
      raw?.verification_markdown,
    ),
    branch: pickString(
      payload.branch,
      payload.branchName,
      payload.branch_name,
      payload.headRef,
      raw?.branch,
    ),
    commitSha: pickString(
      payload.commitSha,
      payload.commit_sha,
      payload.sha,
      raw?.commitSha,
      raw?.commit_sha,
    ),
    changed: pickBoolean(
      payload.changed,
      raw?.changed,
      action === "plan" ? false : null,
    ),
  };

  if (!result.omnigentSessionId) {
    throw new Error("Omnigent response did not include a session identifier.");
  }
  if (result.changed == null) {
    result.changed = Boolean(result.branch || result.commitSha);
  }
  return result;
}

function buildOmnigentBundle(ctx) {
  const paths = ["omnigent-agent", "skills"];
  const files = [];
  for (const relativePath of paths) {
    const absolutePath = path.join(ctx.agentRoot, relativePath);
    if (!fs.existsSync(absolutePath)) continue;
    collectBundleFiles(absolutePath, relativePath, files);
  }

  if (files.length === 0) {
    throw new Error("No Omnigent bundle files were found in omnigent-agent/ or skills/.");
  }

  return {
    root: "omnigent-agent",
    fileCount: files.length,
    files,
  };
}

function collectBundleFiles(baseDir, relativeDir, files) {
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    const absolutePath = path.join(baseDir, entry.name);
    const relativePath = path.join(relativeDir, entry.name).replaceAll(path.sep, "/");
    if (entry.isDirectory()) {
      collectBundleFiles(absolutePath, relativePath, files);
    } else if (entry.isFile()) {
      files.push({
        path: relativePath,
        content: fs.readFileSync(absolutePath, "utf8"),
      });
    }
  }
}

function latestPlanComment(ctx, issueNumber) {
  const comments = ghJson(ctx, "api", `repos/${repo(ctx)}/issues/${issueNumber}/comments`);
  const plans = comments.filter((comment) => typeof comment.body === "string" && comment.body.includes(PLAN_MARKER));
  const latest = plans.at(-1);
  if (!latest) {
    throw new Error("No agent plan comment found. Run /agent plan before approving implementation.");
  }
  return {
    body: latest.body,
    planMeta: extractPlanMetadata(latest.body),
    sessionMeta: extractSessionMetadata(latest.body),
    planText: stripMarkers(latest.body),
  };
}

function allowMissingSecrets(env) {
  return ["1", "true", "yes", "on"].includes(String(env.AGENT_ALLOW_MISSING_SECRETS || "").toLowerCase())
    || String(env.NODE_ENV || "").toLowerCase() === "test";
}

function readEvent(ctx) {
  const file = ctx.env.GITHUB_EVENT_PATH;
  if (!file) throw new Error("GITHUB_EVENT_PATH is not set.");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function assertIssue(issue, phase) {
  if (!issue) throw new Error(`No issue payload available for ${phase}.`);
  if (issue.pull_request && phase !== "follow-up") {
    throw new Error(`Expected an issue payload for ${phase}, but received a pull request payload.`);
  }
}

function assertTrusted(ctx, event) {
  const allowed = (ctx.env.AGENT_ALLOWED_ASSOCIATIONS || "OWNER,MEMBER,COLLABORATOR")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const association = (event.comment?.author_association || event.issue?.author_association || "").toUpperCase();
  if (!allowed.includes(association)) {
    throw new Error(`User association ${association || "unknown"} is not allowed to run the agent.`);
  }
}

function gh(ctx, ...args) {
  return ctx.execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...ctx.env, GH_TOKEN: ctx.env.GH_TOKEN || ctx.env.GITHUB_TOKEN },
  }).trim();
}

function ghJson(ctx, ...args) {
  return JSON.parse(gh(ctx, ...args));
}

function repo(ctx) {
  if (!ctx.env.GITHUB_REPOSITORY) throw new Error("GITHUB_REPOSITORY is not set.");
  return ctx.env.GITHUB_REPOSITORY;
}

function ensureLabels(ctx, issueNumber, labels) {
  for (const label of labels) {
    try {
      gh(ctx, "label", "create", label, "--color", "7057ff", "--description", "Managed by the GitHub coding agent");
    } catch {
      // Label probably already exists.
    }
    gh(ctx, "issue", "edit", String(issueNumber), "--add-label", label);
  }
}

function removeLabels(ctx, issueNumber, labels) {
  for (const label of labels) {
    try {
      gh(ctx, "issue", "edit", String(issueNumber), "--remove-label", label);
    } catch {
      // Label may not be present.
    }
  }
}

function setOutput(ctx, name, value) {
  const outputFile = ctx.env.GITHUB_OUTPUT;
  if (!outputFile) {
    console.log(`${name}=${value}`);
    return;
  }
  fs.appendFileSync(outputFile, `${name}<<__agent_output__\n${value}\n__agent_output__\n`);
}

function ensureOutDir(ctx) {
  fs.mkdirSync(ctx.outDir, { recursive: true });
}

function writeFile(ctx, name, content) {
  fs.writeFileSync(path.join(ctx.outDir, name), content);
}

function writeJsonFile(ctx, name, value) {
  writeFile(ctx, name, `${JSON.stringify(value, null, 2)}\n`);
}

function outputPath(ctx, name) {
  return path.join(ctx.outDirRelative, name).replaceAll(path.sep, "/");
}

function skillLines() {
  return REQUIRED_SKILLS.map((skill) => `- Use ${skill}.`).join("\n");
}

function readOptional(ctx, name) {
  const file = path.join(ctx.outDir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function readRequired(ctx, name) {
  const value = readOptional(ctx, name);
  if (!value) {
    throw new Error(`Expected ${name} to exist in ${ctx.outDir}.`);
  }
  return value;
}

function readJsonOptional(ctx, name) {
  const text = readOptional(ctx, name);
  return text ? JSON.parse(text) : null;
}

function readJsonRequired(ctx, name) {
  const value = readJsonOptional(ctx, name);
  if (!value) {
    throw new Error(`Expected JSON file ${name} to exist in ${ctx.outDir}.`);
  }
  return value;
}

function fenced(value) {
  return `\`\`\`markdown\n${String(value).replaceAll("```", "`\u200b``")}\n\`\`\``;
}

function marker(prefix, payload) {
  return `${prefix}${JSON.stringify(payload)} -->`;
}

function slug(value) {
  return (value || "work")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "work";
}

function idFrom(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function otelAttributes(values) {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: { stringValue: String(value) },
  }));
}

function postJson(url, payload, headers) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const request = https.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        ...headers,
      },
    }, (response) => {
      let data = "";
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve(data);
        else reject(new Error(`HTTP ${response.statusCode}: ${data}`));
      });
    });
    request.on("error", reject);
    request.write(body);
    request.end();
  });
}

function normalizeBaseUrl(value) {
  const url = String(value || "").trim();
  if (!url) throw new Error("OMNIGENT_BASE_URL is required.");
  return url.endsWith("/") ? url : `${url}/`;
}

function parseJsonMaybe(value) {
  if (typeof value !== "string") return value && typeof value === "object" ? value : null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function looksLikeFinalPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.type && ["result", "final", "completed", "done"].includes(String(payload.type).toLowerCase())) return true;
  if (payload.event && ["result", "final", "completed", "done"].includes(String(payload.event).toLowerCase())) return true;
  if (payload.result || payload.output) return true;
  return Boolean(
    payload.planMarkdown
      || payload.plan_markdown
      || payload.verificationMarkdown
      || payload.verification_markdown
      || payload.sessionId
      || payload.session_id
      || payload.omnigentSessionId
      || payload.omnigent_session_id
  );
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function pickBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function numberFrom(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function booleanFrom(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isEntrypoint() {
  const entry = process.argv[1];
  return entry ? path.resolve(entry) === MODULE_FILE : false;
}

if (isEntrypoint()) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}
