import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OMNIGENT_RUN_PATH = "/api/github-agent/runs";
const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

export class OmnigentClient {
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl || process.env.OMNIGENT_BASE_URL || "");
    this.authToken = options.authToken || process.env.OMNIGENT_AUTH_TOKEN || "";
    this.agentName = options.agentName || process.env.OMNIGENT_AGENT_NAME || "github-issue-agent";
    this.fetch = options.fetch || fetch;
    this.repoRoot = options.repoRoot || defaultRepoRoot;
  }

  async run(job, context = {}) {
    if (!this.authToken) {
      throw new Error("OMNIGENT_AUTH_TOKEN is required for omnigent runs.");
    }

    const payload = buildPayload(this, job, context);
    const response = await this.fetch(new URL(OMNIGENT_RUN_PATH, this.baseUrl), {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${this.authToken}`,
        "Content-Type": "application/json",
        "X-Omnigent-Agent": this.agentName,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout((job.agent.omnigent.timeoutSeconds || job.agent.timeoutSeconds || 60) * 1000),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Omnigent request failed with HTTP ${response.status}: ${text.slice(0, 1000)}`);
    }

    const contentType = String(response.headers.get("content-type") || "");
    const raw = contentType.includes("text/event-stream")
      ? await readSseResponse(response)
      : parseJsonMaybe(await response.text()) || {};

    return normalizeOmnigentResult(job, raw);
  }

  buildBundle() {
    const files = [];
    for (const relativePath of ["omnigent-agent", "skills"]) {
      const absolutePath = path.join(this.repoRoot, relativePath);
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
}

function buildPayload(client, job, context) {
  const repository = {
    fullName: job.repository.fullName,
    cloneUrl: job.repository.cloneUrl || "",
    defaultBranch: job.repository.defaultBranch || "main",
  };
  const pullRequest = job.target.kind === "pull_request"
    ? {
        number: job.target.pullRequestNumber,
        title: context.pullRequest?.title || "",
        body: context.pullRequest?.body || "",
        headRef: job.workflow?.repository?.headRef || context.pullRequest?.headRef || "",
        baseRef: job.workflow?.repository?.baseRef || context.pullRequest?.baseRef || repository.defaultBranch,
        htmlUrl: context.pullRequest?.htmlUrl || "",
      }
    : null;

  return {
    protocolVersion: 1,
    action: job.target.action,
    sessionId: job.sessionId,
    agentName: client.agentName,
    timeoutSeconds: job.agent.omnigent.timeoutSeconds || job.agent.timeoutSeconds || 60,
    model: job.agent.model || null,
    prompt: job.prompt,
    planId: job.target.planId || null,
    preferredBranch: job.workflow?.repository?.headRef || null,
    repository,
    issue: job.target.kind === "issue" ? {
      number: job.target.issueNumber,
      title: context.issue?.title || "",
      body: context.issue?.body || "",
      htmlUrl: context.issue?.htmlUrl || "",
    } : null,
    pullRequest,
    trigger: {
      tool: context.command?.tool || "agent",
      action: job.target.action,
      remainder: context.command?.remainder || "",
      actor: job.target.actor || "unknown",
      association: context.association || "",
      commentId: job.target.commentId || null,
      commentBody: job.target.triggerText || "",
    },
    bundle: client.buildBundle(),
  };
}

async function readSseResponse(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines = [];
  let finalPayload = null;

  function flushEvent() {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }

    const rawData = dataLines.join("\n");
    const payload = parseJsonMaybe(rawData) ?? rawData;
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
      if (line === "") flushEvent();
      else if (line.startsWith("event:")) eventName = line.slice("event:".length).trim() || "message";
      else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
      index = buffer.indexOf("\n");
    }
  }

  if (buffer.trim()) dataLines.push(buffer.trim());
  flushEvent();

  if (!finalPayload) {
    throw new Error("Omnigent SSE stream ended without a final result payload.");
  }

  return finalPayload;
}

function normalizeOmnigentResult(job, raw) {
  const payload = raw?.result || raw?.output || raw?.data || raw || {};
  const omnigentSessionId = pickString(
    payload.omnigentSessionId,
    payload.sessionId,
    payload.session_id,
    payload.omnigent_session_id,
    job.sessionId,
  );
  const planMarkdown = pickString(
    payload.planMarkdown,
    payload.plan_markdown,
    payload.plan,
    raw?.text,
  );
  const verificationMarkdown = pickString(
    payload.verificationMarkdown,
    payload.verification_markdown,
    payload.verification,
    payload.summary,
  );
  const branch = pickString(
    payload.branch,
    payload.branchName,
    payload.branch_name,
    payload.headRef,
    job.workflow?.repository?.headRef || "",
  );
  const commitSha = pickString(
    payload.commitSha,
    payload.commit_sha,
    payload.sha,
  );
  const changed = pickBoolean(payload.changed, raw?.changed, job.target.action === "plan" ? false : null)
    ?? Boolean(branch || commitSha);

  if (!omnigentSessionId) {
    throw new Error("Omnigent response did not include a session identifier.");
  }

  return {
    sessionId: omnigentSessionId,
    planMarkdown,
    verificationMarkdown,
    branch,
    commitSha,
    changed,
    raw,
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

function normalizeBaseUrl(value) {
  const url = String(value || "").trim();
  if (!url) throw new Error("OMNIGENT_BASE_URL is required for omnigent runs.");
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
