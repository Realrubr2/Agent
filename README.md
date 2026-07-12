# Reusable GitHub Omnigent Agent

This repository is the central agent repo. It owns the reusable GitHub Actions workflows, the glue script, and the bundled skills.

Each application repository only needs tiny workflow stubs plus secrets.

## What This Agent Does

- `/agent plan` or `/opencode plan` on an issue creates an implementation plan comment.
- `/agent approve` or `/opencode approve` on that issue runs the remote Omnigent agent, pushes a branch, and opens a pull request.
- `/agent improve <request>` or `/opencode improve <request>` on the pull request updates the PR branch through the same Omnigent session.

The reusable workflows keep the existing GitHub Actions UX, and the webhook orchestrator/worker path now uses the same Omnigent execution contract. The Omnigent bundle that gets sent on each run lives in `omnigent-agent/` plus the versioned `skills/` directory in this repo.

## Central Repo Layout

```text
.
|-- .github/workflows/
|   |-- reusable-plan.yml
|   |-- reusable-implement.yml
|   `-- reusable-pr-followup.yml
|-- apps/
|   |-- orchestrator/
|   `-- worker/
|-- omnigent-agent/
|   |-- agent.yaml
|   `-- instructions.md
|-- src/
|   `-- agent-glue.mjs
|-- skills/
|   |-- code-review/
|   |   `-- SKILL.md
|   |-- control-ui/
|   |   `-- SKILL.md
|   `-- mise-typescript-starter/
|       `-- SKILL.md
`-- examples/app-repo-workflows/
    |-- agent-plan.yml
    |-- agent-implement.yml
    `-- agent-pr-followup.yml
```

## App Repo Setup

Copy the files from `examples/app-repo-workflows/` into the application repo's `.github/workflows/` directory.

The app repo should end up with:

```text
.github/workflows/
|-- agent-plan.yml
|-- agent-implement.yml
`-- agent-pr-followup.yml
```

By default the example stubs call:

```yaml
uses: realrubr2/Agent/.github/workflows/reusable-plan.yml@main
```

If the central repo is named differently, replace `realrubr2/Agent` in all three app workflow stubs.

## Required Secrets

Add these secrets to every app repo that will use the agent:

- `OMNIGENT_BASE_URL`
- `OMNIGENT_AUTH_TOKEN`
- `LANGFUSE_PUBLIC_KEY`
- `LANGFUSE_SECRET_KEY`
- `LANGFUSE_HOST` optional, defaults to Langfuse Cloud behavior in the glue script

The workflow uses GitHub's built-in `GITHUB_TOKEN` for comments, labels, branches, and pull requests.

## Required Variables

Add these repository variables to every app repo:

- `provider_model` optional model identifier forwarded to Omnigent.
- `OMNIGENT_AGENT_NAME` optional remote agent name override.
- `OMNIGENT_TIMEOUT_SECONDS` optional Omnigent request timeout override.

## Permissions

The app workflow stubs include the required permissions:

- `id-token: write`.
- `contents: read` for planning.
- `contents: write` for implementation and PR follow-up.
- `issues: write` for issue comments and labels.
- `pull-requests: write` for PR creation and updates.
- `actions: read`.

Repository settings must allow GitHub Actions to create and approve pull requests if your org/repo restricts that.

## Trust Gate

Only users with these author associations can trigger the agent by default:

```text
OWNER,MEMBER,COLLABORATOR
```

To override that per app repo, pass `allowed_associations` from a stub:

```yaml
jobs:
  plan:
    uses: realrubr2/Agent/.github/workflows/reusable-plan.yml@main
    with:
      allowed_associations: OWNER,MEMBER,COLLABORATOR
    secrets: inherit
```

Keep this strict for public repositories because the agent can spend API credits and write code.

## Optional Version Pinning

For stability, replace `@main` in app repo workflow stubs with a tag:

```yaml
uses: realrubr2/Agent/.github/workflows/reusable-plan.yml@v0.1.0
```

Then release new central-agent versions by tagging this repo.

## Commands

In an app repo issue:

```text
/agent plan
```

After reviewing the plan:

```text
/agent approve
```

On the generated PR:

```text
/agent improve make the tests cover the empty state too
```

Aliases with `/opencode` also work:

```text
/opencode plan
/opencode approve
/opencode improve ...
```

## Local Check

Run this in the central agent repo:

```bash
mise run check
```

Useful worker commands:

```bash
mise run worker:test
node --test apps/worker/test/omnigent-runner.test.mjs
mise run worker:test:opencode
mise run worker:test:opencode-container
```

Useful orchestrator commands:

```bash
mise run orchestrator:dev
mise run orchestrator:test
```

The webhook orchestrator lives in `apps/orchestrator`. It listens on `/webhooks/github`, validates GitHub webhook signatures, parses `/agent` and `/opencode` commands, creates worker jobs, and launches the disposable worker. The worker now uses the Omnigent gateway for remote plan/implement/follow-up runs when the mode is `omnigent`.

## Omnigent Gateway Contract

Both the GitHub Actions path and the webhook worker path post plan/implement/follow-up requests to `POST /api/github-agent/runs` on `OMNIGENT_BASE_URL` with a bearer token from `OMNIGENT_AUTH_TOKEN`.

The gateway is expected to:

- authenticate the GitHub Actions caller
- create or resume an Omnigent session
- run the versioned bundle sent from this repo
- own remote clone/branch/commit/push
- return JSON or SSE that includes a session id plus:
  - `planMarkdown` for `plan`
  - `verificationMarkdown`, `branch`, `changed`, and `commitSha` for `approve` and `improve`
