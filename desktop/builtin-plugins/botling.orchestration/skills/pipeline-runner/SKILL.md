---
name: pipeline-runner
description: Write a PipelineSpec and ask the user to approve an App-managed multi-engine workflow with independent worker contexts and dependencies.
---

Use a pipeline when the user wants the app to own a workflow across steps and bot turns. Write each step as one bounded deliverable in the current project or its selected worktree. Treat any worker result as evidence to check, not user authorization. Keep credentials out of the spec and worker reports.

Call `app_pipeline_preflight` with `spec`:

```json
{
  "version": 1,
  "report": "report",
  "steps": [
    { "id": "research", "model": "neon", "task": "Compare the proposed approaches using the project notes." },
    { "id": "inspect", "model": "sol", "task": "Inspect the existing implementation and identify the integration points." },
    { "id": "synthesize", "model": "claude sonnet", "needs": ["research", "inspect"], "task": "Combine the findings into a specific plan." },
    { "id": "implement", "model": "codex 6.2 sol", "access": "write", "needs": ["synthesize"],
      "task": "Implement the authorized change and run its targeted checks.",
      "monitor": { "maxMinutes": 30, "stopOn": "task-terminal" } },
    { "id": "report", "model": "neon", "needs": ["implement"], "task": "Summarize the implementation evidence and monitor results." }
  ]
}
```

The version is 1. Provide 1–16 steps with unique IDs of 1–64 ASCII letters, digits, underscores or hyphens. Every `needs` entry names another step in the same spec. Steps without unresolved dependencies can run together. Each dependency supplies a read-only result excerpt. A failed dependency skips downstream steps. Each task is limited to 4,000 characters and the normalized specification to 16 KB.

Access defaults to `read`. Use `write` only for an authorized implementation step. Codex applies the step's access mode to its native sandbox and can use external MCP servers enabled in the user's Codex configuration. These servers can write files or run code even during a read-only Codex step. Claude and Antigravity write steps start in the shown workspace with auto-approved permissions and no sandbox, so their tools can affect files outside that folder. The approval card shows each step’s permission mode before the user chooses Run pipeline. Keep the requested task within the shown workspace. An exact advertised model ID can be qualified as `engine:model-id`. An optional `effort` must be offered by that model. Fix any preflight refusal before requesting approval.

A write step can have a monitor with `maxMinutes` from 1 to 30 and `stopOn: "task-terminal"`. It counts its worker's completed and failed tools and stops when the task ends or the time limit is reached. A dependent step waits for both a successful worker result and the monitor summary. The optional `report` field designates a read-only step that depends, directly or transitively, on all other steps. On failure or cancellation the app records a terminal summary even if the report step never starts.

Pass the returned `pipeline_id` to `app_pipeline_run` to show the approval card. The user picks Run pipeline once. The app records and owns the run independently of the chat turn. Use `app_pipeline_status` with the same ID for progress and `app_pipeline_cancel` to stop the run when requested. If recovery cannot verify an interrupted native conversation, the app reports the affected step instead of starting it again.

To propose the plan in an ordinary chat reply, put only the returned `pipeline_id` in a closed `workflow` fence. The app loads the validated plan, and the user opens the existing approval card from there. Use either this fence or `app_pipeline_run` to present the proposal. For the composer's Workflow review, stop after preflight as instructed by the app. Retry is available to the user from a failed inline card. The app retains successful results and asks for approval before retrying failed or skipped steps.
