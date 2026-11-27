# Architecture Specification: Data Models & State Machines

## 1. Document Context & Purpose

This specification defines the core data contracts, state machines and invariants of **Botling**. Specifically, it covers:
1. **`WorkerLedgerRecord` v3**: The canonical durable record for all background and delegated AI worker tasks.
2. **Bot Session & File-First Memory Data Models**: `BotSessionState`, `SessionWarmCacheEntry`, and markdown `.bot/memory.md` storage.
3. **State Projections**: The deterministic mapping functions from core ledger state to UI and subsystem views.
4. **State Machine Specifications**:
   - Bot Session & Warm Cache Lifecycle (`stateDiagram-v2`).
   - Worker Lifecycle State Machine (`stateDiagram-v2`).
   - Worker Report Delivery State Machine (`stateDiagram-v2`).

---

## 2. Bot Session & Memory Data Models

### 2.1 File-First Memory Schema (`.bot/memory.md`)

Botling stores high-level context in a human-readable, git-tracked markdown file (`.bot/memory.md`). It adheres to four canonical headings and a strict line-budget invariant:

```markdown
# Current status
Concise snapshot of current system or project status.

# In progress
Active tasks, pending refactors, or background worker jobs.

# Waiting on you
Human input blockers, pending code reviews, or approval gates.

# Decided
Architectural and design decisions recorded during sessions.
```

#### Memory Invariants
- **Line Limit Invariant**: `.bot/memory.md` must remain strictly under 150 lines. Idle tidy routines consolidate notes when line budgets approach capacity.
- **Section Headers**: All four headings must be preserved during automated and human edits.
- **Atomic Modification**: Writes to `.bot/memory.md` use atomic file replacement (`writeFileAtomic`) to prevent half-written files on crash.

### 2.2 Bot Session State & Warm Cache Data Structures

```typescript
export type SessionState = "closed" | "idle" | "busy" | "waiting_approval" | "checkpointing";
export type CacheStatus = "cold" | "warming" | "warm" | "evicting";

export interface BotSessionState {
  sessionId: string;                            // Unique session UUID
  botId: string;                                // Bot configuration identifier
  workspacePath: string;                        // Root workspace folder path
  dataFolderPath: string;                       // Path to .bot/ directory
  engine: "claude" | "codex" | "agy";          // Active engine runtime
  state: SessionState;                          // Live session execution state
  turnIndex: number;                            // Current turn sequence number
  activeTurnId: string | null;                  // UUID of turn currently in flight
  lastActiveEpoch: number;                      // Timestamp of last interaction
  lockToken: string | null;                     // Acquired core.lock token
  warmCache: SessionWarmCacheEntry;             // Memory-resident cache descriptor
}

export interface SessionWarmCacheEntry {
  status: CacheStatus;                          // Cache residency state
  memVersion: number;                           // In-memory memory.md version counter
  diskMemVersion: number;                       // Persisted memory.md version counter
  cacheDirty: boolean;                          // In-memory memory notes modified
  residentHistoryTokens: number;                // Primed context token size
  headHandle: unknown | null;                   // Live engine coordinator handle
  warmedAt: number | null;                      // Epoch timestamp when warm status reached
  lastAccessEpoch: number;                      // LRU timestamp for cache eviction
}
```

---

## 3. Canonical Worker Data Model: `WorkerLedgerRecord` v3

Worker state in Botling is unified under a single source of truth: `<member store>/worker-ledger.json` (`desktop/src/core/worker-core/ledger.ts`). It is written exclusively by `WorkerCore` at state transition boundaries (launch, end, report settlement, owner change, crash recovery) using atomic file writes (`writeFileAtomic`).

```typescript
export interface WorkerLedgerRecord {
  v: 3;
  id: string;                                   // Task UUID
  engine: "claude" | "codex" | "agy";          // Engine runtime
  adapter: "claude-process" | "codex-thread" | "agy-acp" | "component-editor";
  name: string;                                 // Worker label
  instructions: string;                         // Initial prompt instructions
  type: string | null;                          // Subagent classification type
  ownerSessionId: string;                       // Coordinator session ID
  run: number;                                  // Monotonically increasing run count
  segment?: number;                             // Post-restart run segment counter
  status: WorkerStatus;                         // Core status
  report: WorkerReportRecord;                   // Delivery & checkpoint status
  conversationId: string | null;                // Engine-level session/thread handle
  processes: ProcessIdentity[];                 // Tracked PIDs (max 8, sorted oldest to newest)
  owner?: WorkerOwner;                          // Associated owner metadata
  createdAt: number;                            // Creation epoch timestamp
  runStartedAt: number | null;                  // Active run start timestamp
  endedAt: number | null;                       // Termination timestamp
  interruptedBy?: "quit" | "restart" | "crash"; // Reason for interruption
  recovery?: "required";                        // Indicates orphaned process verification needed
  cleanup?: "pending" | "failed";               // Asynchronous process tree cleanup status
  engineData: Record<string, unknown>;          // Engine-private opaque state
}

export interface WorkerReportRecord {
  state: ReportState;                           // Report delivery state
  text: string | null;                          // Final report prose
  status: RunStatus | null;                     // Terminal run outcome
  attempts: number;                             // Delivery attempts to coordinator
  checkpoint?: ReportCheckpoint;                // Checkpoint outcome & evidence
}

export interface ReportCheckpoint {
  outcome: string;                              // Outcome disposition (e.g. accepted, rejected)
  evidence: string;                             // Supporting evidence string
  dependencyTaskId?: string;                    // Associated dependency task ID
}
```

---

## 4. Worker State Vocabulary & Status Projections

The tuple `(status, report.state, cleanup)` uniquely defines the worker state. All external views (`WorkerInfo.state`, `subagents.json`, `agents.json`, and the chat chip) are pure projections (`desktop/src/core/worker-core/status.ts`).

### 4.1 Vocabulary Definitions

| Type | Allowed Values | Semantic Meaning |
|---|---|---|
| `WorkerStatus` | `new` | Initialized record; has never launched a process. |
| | `running` | Child process or engine thread is actively executing. |
| | `done` | Engine exited successfully with a completed result. |
| | `failed` | Engine exited with an error, exception, or non-zero code. |
| | `stopped` | Explicitly aborted by user or coordinator stop command. |
| | `interrupted` | Abnormally terminated by host restart, crash, or SIGKILL. |
| `ReportState` | `none` | No report is owed (while running, stopped, or new). |
| | `pending` | Run ended; report is waiting for coordinator pickup. |
| | `dispatching` | Report is being transferred (e.g. Antigravity `beginReport`). |
| | `delivered` | Coordinator received report; awaiting checkpoint decision. |
| | `acknowledged` | Fully settled (policy `none` at delivery; policy `checkpoint` after review). |
| | `unresolved` | Coordinator exceeded max delivery attempts without deciding. |
| | `routed` | Ownership transferred to another bot; report emitted for routing. |

### 4.2 Projection Matrix

```mermaid
flowchart LR
    LedgerState["Ledger Record<br/>(status, report.state, cleanup)"]

    LedgerState -->|"workerState()"| WorkerInfoState["WorkerInfo.state<br/>('idle' | 'running' | 'reportPending' | 'failed' | 'stopped' | 'interrupted')"]
    LedgerState -->|"subagentStatus()"| SubagentRowState["subagents.json<br/>('running' | 'completed' | 'failed' | 'stopped')"]
    LedgerState -->|"agentState()"| AgentJsonState["agents.json<br/>('idle' | 'running' | 'reportPending' | 'completed' | 'failed' | 'stopped' | 'interrupted')"]
    LedgerState -->|"chipStatus()"| ChatChipState["Chat Chip<br/>('running' | 'completed' | 'failed' | 'interrupted' | 'killed')"]
```

#### Exact Projection Formulas
- **`showsFailed(r)`**:
  $$\text{cleanup} = \text{"failed"} \lor (\text{report.state} = \text{"unresolved"} \land \text{status} \in \{\text{"done"}, \text{"failed"}\})$$
- **`reportOwed(state)`**:
  $$\text{state} \in \{\text{"pending"}, \text{"dispatching"}, \text{"delivered"}\}$$
- **Chat Chip (`chipStatus`)**:
  1. If `showsFailed(r)` $\to$ `failed`
  2. If `status == "running"` $\to$ `running`
  3. If `status == "done"` $\to$ `completed`
  4. If `status == "failed"` $\to$ `failed`
  5. If `status == "interrupted"` $\to$ `interrupted`
  6. Otherwise (`stopped`, `new`) $\to$ `killed`

---

## 5. State Machine Specifications

### 5.1 Bot Session & Warm Cache Lifecycle State Machine

The Bot Session lifecycle governs cache priming, interactive turn processing, human approval pauses, checkpointing, and cache eviction under memory pressure.

```mermaid
stateDiagram-v2
    [*] --> Closed: Initial State

    Closed --> Warming: Open Workspace (Acquire core.lock)
    Warming --> Warm_Idle: Warm Cache Primed (.bot/memory.md loaded)

    Warm_Idle --> Busy_Executing: User Prompt or Routine Trigger
    Busy_Executing --> WaitingApproval: Gated Action (ApprovalSheet Prompt)
    WaitingApproval --> Busy_Executing: Operator Grants Permission
    WaitingApproval --> Warm_Idle: Operator Rejects Action

    Busy_Executing --> Checkpointing: Turn Finished (Dirty notes generated)
    Checkpointing --> Warm_Idle: Checkpoint Committed (Atomic disk flush)

    Warm_Idle --> Evicting: Memory Pressure or Idle Sleep Timeout
    Evicting --> Closed: Cache Flushed & Lock Released

    Closed --> [*]
```

### 5.2 Worker Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> New: Initial Registration

    New --> Running: Handoff or Launch
    Running --> Done: End (success)
    Running --> Failed: End (error or exit code)
    Running --> Stopped: Stop / Cancel (SIGTERM/SIGKILL)
    Running --> Interrupted: Host Restart / Crash

    Done --> Running: Next Run (segment incremented)
    Failed --> Running: Next Run
    Stopped --> Running: Next Run
    Interrupted --> Running: Send (After process recovery confirmed)

    state Stopped {
        [*] --> CleanupPending
        CleanupPending --> CleanupDone: Process tree gone
        CleanupPending --> CleanupFailed: SIGKILL timeout or PID alive
    }

    state Interrupted {
        [*] --> RecoveryRequired
        RecoveryRequired --> RecoveryConfirmed: Stale PID verification
    }
```

### 5.3 Worker Report Delivery State Machine

The report delivery lifecycle manages handover from the worker to the coordinator conversation. Delivery adheres to one of two policies:
- **`Ack = "none"` (Claude)**: Immediate acknowledgment upon single delivery.
- **`Ack = "checkpoint"` (Codex, Antigravity)**: Coordinator must review evidence and emit an explicit checkpoint (`app_task_checkpoint`) within at most 2 delivery attempts.

```mermaid
stateDiagram-v2
    [*] --> None: Worker Running or Stopped
    None --> Pending: Run Ends (done or failed)

    Pending --> Routed: Bot Ownership Transferred (SetOwner)
    Pending --> Acknowledged: Deliver taken (Ack is none)

    Pending --> Dispatching: BeginReport (port queues turn)
    Dispatching --> Delivered: FinishReport (turn completed)
    Dispatching --> Pending: RetryUncertain (crash or timeout, tries < 2)
    Dispatching --> Unresolved: RetryUncertain (tries >= 2)
    Delivered --> Acknowledged: Checkpoint (Coordinator approval)
    Delivered --> Unresolved: Delivery timeout (max tries exceeded)

    Acknowledged --> [*]
    Unresolved --> [*]
    Routed --> [*]
```
