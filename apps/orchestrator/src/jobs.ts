import crypto from "node:crypto";

const PLAN_MARKER = "<!-- agent-plan:";
const SESSION_MARKER = "<!-- agent-session:";

export function buildWorkerJob({ event, command, config, latestPlan = "", latestPlanMeta = null }) {
  const repository = event.repository || {};
  const issue = event.issue || {};
  const actor = event.comment?.user?.login || event.sender?.login || issue.user?.login || "unknown";
  const now = Date.now();
  const issueOrPrNumber = issue.number || 0;
  const isPr = Boolean(issue.pull_request);
  const sessionMeta = command.action === "improve"
    ? extractSessionMetadata(issue.body || "")
    : extractLatestSessionMeta(latestPlanMeta, issue.body || "");
  const seed = [
    repository.full_name || "unknown",
    issueOrPrNumber,
    event.comment?.id || event.action || "event",
    command.action,
    now,
  ].join(":");
  const id = idFrom(seed).slice(0, 12);
  const sessionId = sessionMeta?.session_id
    || sessionMeta?.omnigent_session_id
    || sessionIdFor(repository.full_name, issueOrPrNumber);

  const agentSettings = agentSettingsForAction(config, command.action);

  return {
    jobId: `job_${command.action}_${id}`,
    sessionId,
    attempt: 1,
    prompt: buildPrompt({ event, command, latestPlan }),
    repository: {
      owner: repository.owner?.login || repository.full_name?.split("/")[0] || "",
      name: repository.name || repository.full_name?.split("/")[1] || "",
      fullName: repository.full_name || "unknown/unknown",
      cloneUrl: repository.clone_url || "",
      defaultBranch: repository.default_branch || "main",
    },
    target: {
      action: command.action,
      kind: isPr ? "pull_request" : "issue",
      issueNumber: isPr ? null : issueOrPrNumber,
      pullRequestNumber: isPr ? issueOrPrNumber : null,
      commentId: event.comment?.id || null,
      actor,
      triggerText: event.comment?.body || issue.body || "",
      planId: latestPlanMeta?.plan?.plan_id || sessionMeta?.plan_id || null,
    },
    agent: {
      mode: agentSettings.mode,
      model: agentSettings.model,
      agentName: config.agentName,
      timeoutSeconds: timeoutForMode(config, agentSettings.mode),
      workspaceDir: config.workerWorkspaceDir || null,
      omnigent: {
        apiBaseUrl: config.omnigentBaseUrl || null,
        agentName: config.omnigentAgentName || config.agentName,
        timeoutSeconds: config.omnigentTimeoutSeconds,
      },
      opencode: {
        startServer: true,
      },
      langfuse: {
        enabled: false,
        traceId: sessionId,
        sessionId,
        tags: ["orchestrator", command.action],
      },
    },
  };
}

function agentSettingsForAction(config, action) {
  if (action === "plan") {
    return {
      mode: config.planAgentMode || config.agentMode,
      model: config.planAgentModel || config.agentModel,
    };
  }

  return {
    mode: config.implementationAgentMode || config.agentMode,
    model: config.implementationAgentModel || config.agentModel,
  };
}

export function planMarker(job) {
  return `${PLAN_MARKER}${JSON.stringify({
    job_id: job.jobId,
    plan_id: job.jobId,
    session_id: job.sessionId,
  })} -->`;
}

export function sessionMarker(job) {
  return `${SESSION_MARKER}${JSON.stringify({
    issue: job.target.issueNumber || null,
    plan_id: job.target.planId || job.jobId,
    session_id: job.sessionId,
    omnigent_session_id: job.sessionId,
  })} -->`;
}

export function buildPrompt({ event, command, latestPlan = "" }) {
  const repository = event.repository?.full_name || "unknown";
  const issue = event.issue || {};
  const actor = event.comment?.user?.login || event.sender?.login || "unknown";

  if (command.action === "plan") {
    return [
      "You are the planning phase of a GitHub issue-to-PR coding agent.",
      "",
      "Analyze the repository and issue. Produce an implementation plan only.",
      "",
      `Repository: ${repository}`,
      `Issue: #${issue.number || "unknown"} ${issue.title || ""}`,
      `Requester: ${actor}`,
      "",
      "Issue body:",
      fenced(issue.body || ""),
      "",
      event.comment ? `Planning comment:\n${fenced(event.comment.body || "")}` : "",
    ].filter(Boolean).join("\n");
  }

  if (command.action === "approve") {
    return [
      "You are the implementation phase of a GitHub issue-to-PR coding agent.",
      "",
      "Implement the approved plan for this issue. Keep changes focused and avoid unrelated refactors.",
      "",
      `Repository: ${repository}`,
      `Issue: #${issue.number || "unknown"} ${issue.title || ""}`,
      "",
      "Issue body:",
      fenced(issue.body || ""),
      "",
      "Approved plan:",
      fenced(latestPlan || "No prior plan was found by the orchestrator."),
      "",
      "Approval comment:",
      fenced(event.comment?.body || ""),
    ].join("\n");
  }

  return [
    "You are updating an existing agent-created pull request based on reviewer feedback.",
    "",
    "Apply only the requested improvement. Keep the PR branch focused.",
    "",
    `Repository: ${repository}`,
    `Pull request: #${issue.number || "unknown"} ${issue.title || ""}`,
    "",
    "Reviewer request:",
    fenced(command.remainder || event.comment?.body || ""),
  ].join("\n");
}

export function extractLatestPlan(comments) {
  const plans = (comments || [])
    .filter((comment) => typeof comment.body === "string" && comment.body.includes(PLAN_MARKER));
  const latest = plans.at(-1);
  if (!latest) return "";
  return stripMarkers(latest.body);
}

export function extractLatestPlanMetadata(comments) {
  const plans = (comments || [])
    .filter((comment) => typeof comment.body === "string" && comment.body.includes(PLAN_MARKER));
  const latest = plans.at(-1);
  if (!latest) return null;
  return {
    plan: extractPlanMetadata(latest.body),
    session: extractSessionMetadata(latest.body),
    body: latest.body,
  };
}

export function extractSessionMetadata(value) {
  return extractMarker(value, SESSION_MARKER);
}

function extractPlanMetadata(value) {
  return extractMarker(value, PLAN_MARKER);
}

function extractMarker(value, prefix) {
  const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}([\\s\\S]*?)-->`, "g").exec(value || "");
  if (!match) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch {
    return null;
  }
}

function stripMarkers(value) {
  return String(value || "")
    .replace(/<!-- agent-plan:[\s\S]*?-->/g, "")
    .replace(/<!-- agent-session:[\s\S]*?-->/g, "")
    .trim();
}

function sessionIdFor(repositoryFullName, number) {
  const slug = String(repositoryFullName || "unknown")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
  return `session_${slug}_${number || "event"}`;
}

function fenced(value) {
  return `\`\`\`markdown\n${String(value).replaceAll("```", "`\u200b``")}\n\`\`\``;
}

function idFrom(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function timeoutForMode(config, mode) {
  return ["omnigent", "omniagent"].includes(String(mode || "").toLowerCase())
    ? config.omnigentTimeoutSeconds
    : config.opencodeTimeoutSeconds;
}

function extractLatestSessionMeta(latestPlanMeta, issueBody) {
  return latestPlanMeta?.session || extractSessionMetadata(issueBody);
}
