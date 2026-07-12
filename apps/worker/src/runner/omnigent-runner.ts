import { OmnigentClient } from "../services/omnigent-client.js";
import { redactSecrets } from "../utils/redact.js";

export class OmnigentRunner {
  constructor(options = {}) {
    this.kind = "omnigent";
    this.label = "Omnigent";
    this.env = options.env || process.env;
    this.store = options.store;
    this.dependencies = options.dependencies || {};
  }

  async run(job, context = {}) {
    const attempt = context.attempt || job.attempt || 1;
    const client = this.dependencies.omnigentClient || new OmnigentClient({
      baseUrl: job.agent.omnigent.apiBaseUrl || this.env.OMNIGENT_BASE_URL,
      authToken: this.env.OMNIGENT_AUTH_TOKEN,
      agentName: job.agent.omnigent.agentName || this.env.OMNIGENT_AGENT_NAME || job.agent.agentName,
    });

    const response = await client.run(job, context);
    await this.append(job, attempt, "system", "omnigent_session_bound", `omnigentSessionId=${response.sessionId}`);
    if (response.branch) {
      await this.append(job, attempt, "system", "omnigent_branch_selected", `branch=${response.branch}`);
    }

    const summary = job.target.action === "plan"
      ? response.planMarkdown || `Omnigent session ${response.sessionId} completed planning.`
      : response.verificationMarkdown || `Omnigent session ${response.sessionId} completed ${job.target.action}.`;
    const stdout = job.target.action === "plan"
      ? summary
      : [
          summary,
          response.branch ? `branch=${response.branch}` : "",
          `changed=${response.changed}`,
          response.commitSha ? `commitSha=${response.commitSha}` : "",
        ].filter(Boolean).join("\n");

    return {
      kind: "omnigent",
      mode: job.agent.mode,
      sessionId: job.sessionId,
      jobId: job.jobId,
      attempt,
      status: "succeeded",
      summary,
      stdout,
      omnigent: {
        sessionId: response.sessionId,
        model: job.agent.model,
        agentName: client.agentName,
        apiBaseUrl: redactSecrets(client.baseUrl),
        branch: response.branch || null,
        changed: response.changed,
        commitSha: response.commitSha || null,
      },
      git: {
        changed: response.changed,
        branch: response.branch || null,
        commitSha: response.commitSha || null,
      },
    };
  }

  async append(job, attempt, role, type, message) {
    if (!this.store?.appendTranscript) return;
    await this.store.appendTranscript(job.sessionId, {
      jobId: job.jobId,
      attempt,
      role,
      type,
      message: redactSecrets(message),
    });
  }
}
