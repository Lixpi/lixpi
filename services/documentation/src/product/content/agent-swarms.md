# Swarms

A swarm forms when several participants in an [orchestration session](./agent-orchestration.md) divide an investigation into assignments. The lead can put **multiple Lixpi agents, Claude Code, Codex and customer-provided agents** to work in parallel. Each participant can use its own harness, files, tools and working memory. The lead decides which tasks can start independently and which need evidence from an earlier task.

## One investigation, several agents

Suppose a researcher asks why a new training run scored better on a benchmark. Comparing the run records and scoring code might miss a change in which samples counted. The lead adds a third review and assigns a second Lixpi worker to draw a conclusion from all three reports.

| Participant | Assignment | What the next agent needs |
| --- | --- | --- |
| Lixpi worker | Compare the two run records and identify differences in datasets, seeds and evaluation settings. | A report identifying which conditions actually match. |
| Codex | Inspect the evaluation code at the two recorded revisions using a read-only checkout. | A report linking changes in the metric to specific code. |
| Claude Code | Check the evaluation scripts for changes in filtering and sample selection. | A report identifying any difference in the population being scored. |
| Another Lixpi worker | Read all three reports and answer the researcher's original question. | A comparison that separates measured improvement from changes in how the score was calculated. |

The first three tasks can run concurrently. The fourth needs the reports, so the lead declares those dependencies when it creates the task. A researcher can address a participant directly while the rest of the group works. The orchestrator can tell when the required reports exist. The participants still have to judge whether the evidence supports a conclusion.

## Who can assign work

A person or the lead can assign top-level work. A participant working on an open assignment can split its own task into subtasks, which lets a specialist coordinate another group within the original scope.

An assignment names a responsible participant, an objective and the limits on what the participant can do. The API checks the session generation, the delegator's authority and the assignee's eligibility. Task routing uses a proposed range of model tiers with a reason, or an evaluation of the task where required. A configured session profile restricts which model classes can take the work and sets their priority.

```lixpi-canvas
{
  "title": "Assignment, execution and report pickup",
  "description": "Task IDs survive reassignments and retries. The API queues an intent, admits one current attempt and retains reports for later pickup.",
  "nodes": [
    {
      "id": "lead",
      "title": "Lead or delegator",
      "summary": "The lead sets an objective and limits under the **current lead revision**. A delegator can assign only work within its own task.",
      "detail": "A lead or person may assign top-level work. A participant may split the work assigned to it.",
      "service": {
        "provider": "Session participant or person"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "task",
      "title": "Task and assignment",
      "summary": "The API saves the **stable task ID**, responsible participant and delivery intent together so the assignment survives a disconnect.",
      "detail": "The API retains the task ID, lineage, recipient and intent. An independent assignment can request an allowed sibling.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "attempt",
      "title": "Participant attempt",
      "summary": "The participant works within the **admitted context** while its attempt holds the lease. Callbacks identify that attempt.",
      "detail": "The selected participant receives the authorized task context. Binding and attempt identity constrain every later callback.",
      "icon": "code",
      "service": {
        "provider": "Built-in or native harness"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "pickup",
      "title": "Report pickup",
      "summary": "When capacity opens, the API wakes the delegator or current lead. They can fetch **report references** a page at a time.",
      "detail": "A departed delegator can leave pending reports for the current lead. Busy workers retain the wake until they can receive it.",
      "service": {
        "provider": "Durable wake intent"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "inbox",
      "title": "Report inbox",
      "summary": "The inbox indexes accepted report references by **sequence number** and keeps them across disconnects.",
      "detail": "Reports committed before pickup can share a wake. The pickup names the report references instead of copying all content.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API report delivery"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "report",
      "title": "Attempt settlement",
      "summary": "The API verifies ownership and accepts a task report only from the **current attempt**. A receipt records completion.",
      "detail": "The API checks the task, participant, lease, session and ownership before committing results.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API execution authority"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "lead",
      "target": "task",
      "kind": "forward",
      "label": "Assign task"
    },
    {
      "source": "task",
      "target": "attempt",
      "kind": "forward",
      "label": "Send intent"
    },
    {
      "source": "attempt",
      "target": "report",
      "kind": "forward",
      "label": "Report"
    },
    {
      "source": "report",
      "target": "inbox",
      "kind": "forward",
      "label": "Report + wake"
    },
    {
      "source": "inbox",
      "target": "pickup",
      "kind": "forward",
      "label": "References"
    },
    {
      "source": "pickup",
      "target": "lead",
      "kind": "forward",
      "label": "Wake lead"
    }
  ],
  "columns": [
    [
      "lead",
      "pickup"
    ],
    [
      "task",
      "inbox"
    ],
    [
      "attempt",
      "report"
    ]
  ]
}
```

The API tracks [each attempt](./agent-orchestration.md#what-survives-an-interruption) under the original task ID. Each attempt gets its own lease and grant. The API checks callbacks against the active attempt, so a person can follow an assignment through a retry or handoff without confusing results from different workers.

## Parallel workers and private state

Each participant processes its own queue in order. Different participants can make progress at the same time. If a requested participant is busy, an assignment marked `independent` can request another participant using the same harness. Launch permissions, helper limits, account run slots and available runner capacity still apply.

This is how a swarm can use **multiple built-in Lixpi agents** without making them share one running graph. Each built-in worker has a private conversation partition with its own active run, scratch space and checkpoints. The parent session retains the assignment, delivery, attempt and report. One worker can pause for a clarification while another completes a code review.

Coordination can run in both directions. A Lixpi lead can assign a code review to Codex. A Codex participant with the appropriate [harness tools](./agent-harnesses.md#claude-code-codex-and-custom-harnesses) can split an assigned review and ask a Lixpi worker to check the evaluation records. A participant can reach another session member, an installed domain expert or another workspace conversation when its grant allows that route. Delegation to a paid Lixpi worker from an external harness requires an active assignment and a funded parent allocation. A child inherits the applicable limits on sources, tool families and file access. Read-only work can include reasoning and private scratch while withholding permission to change the workspace.

## How reports become inputs

A direct reply streams into the conversation. A delegated task returns a **report**. To accept one, the API checks the task, participant, lease and current attempt. It commits a completion receipt and an immutable report with a sequence number. The inbox holds references to accepted reports even if the recipient is busy or disconnected.

Several reports can share a wake-up. Once the delegator is available it can fetch the references a page at a time. If the delegator has left, the current lead can receive the reports. Acknowledging delivery alone does not start another reasoning turn.

```lixpi-canvas
{
  "title": "Parallel tasks feed a versioned synthesis",
  "description": "Independent tasks can progress concurrently. Synthesis waits for all declared prerequisites, then pins the exact report identities for recovery and handoff.",
  "nodes": [
    {
      "id": "task-a",
      "title": "Independent task A",
      "summary": "Task A’s **current attempt** tackles the first objective within its own scope. It can run alongside task B.",
      "detail": "The separately assigned worker runs under its own attempt and can progress while another task is active.",
      "icon": "code",
      "service": {
        "provider": "Participant execution"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "report-a",
      "title": "Completed report A",
      "summary": "The API keeps the first accepted result with its **task ID and report sequence** and records completion.",
      "detail": "The report identity belongs to a specific completed task and attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "task-b",
      "title": "Independent task B",
      "summary": "Task B’s **current attempt** tackles the second objective within its own scope. It can proceed while task A is still running.",
      "detail": "An unrelated ready assignment can progress while other work waits for report inputs.",
      "icon": "code",
      "service": {
        "provider": "Participant execution"
      },
      "position": {
        "x": 0,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "report-b",
      "title": "Completed report B",
      "summary": "The API keeps the second accepted result with its **task ID and report sequence** and records completion.",
      "detail": "The synthesis task waits for a completed report from each named prerequisite.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
      },
      "position": {
        "x": 440,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "synthesis",
      "title": "Synthesis task",
      "summary": "Synthesis uses every required report to answer the original question. Retries reuse the **same report sequences**.",
      "detail": "The API waits for each prerequisite and retains the exact report sequence for retries and handoff.",
      "service": {
        "provider": "Session workflow inputs"
      },
      "position": {
        "x": 880,
        "y": 123
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "task-a",
      "target": "report-a",
      "kind": "forward",
      "label": "First result"
    },
    {
      "source": "task-b",
      "target": "report-b",
      "kind": "forward",
      "label": "Second result"
    },
    {
      "source": "report-a",
      "target": "synthesis",
      "kind": "forward",
      "label": "Pin report A"
    },
    {
      "source": "report-b",
      "target": "synthesis",
      "kind": "forward",
      "label": "Pin report B"
    }
  ],
  "columns": [
    [
      "task-a",
      "task-b"
    ],
    [
      "report-a",
      "report-b"
    ],
    [
      "synthesis"
    ]
  ]
}
```

A synthesis task is an ordinary assignment with two extra inputs, `originalQuestion` and `requiredReportTaskIds`. Each prerequisite must already exist and belong to the same delegator. Referring only to earlier tasks prevents a cycle. In the benchmark example, a failed code review with no report leaves synthesis waiting. Unrelated tasks remain free to run.

When every required report exists, the API **pins the task ID and report sequence for each input**. If synthesis moves to another worker or runs again, it reads that same set even if a newer report has since arrived. A bounded set of report contents travels with the assignment. If the rest requires paged retrieval and a native writer lacks the Model Context Protocol (MCP) tools to read it, the router looks for an eligible replacement or leaves the task waiting.

## Corrections during execution

Suppose the researcher discovers that one run ID was wrong. They can correct the investigation task without discarding completed work on the evaluation code. The API records the new instruction against the existing task and withdraws the old attempt's authority. A late result can remain as provisional evidence, but it cannot silently complete the corrected assignment.

```lixpi-canvas
{
  "title": "Recovery keeps the task and proves the predecessor",
  "description": "A corrected task or expired attempt first revokes the predecessor’s authority. A successor can execute after the relevant exit and operation state have been reconciled.",
  "nodes": [
    {
      "id": "correction",
      "title": "Correction or expiry",
      "summary": "New instructions or a lease expiry trigger recovery. The API keeps the **original task ID** and records the previous attempt’s ID.",
      "detail": "The API preserves the same task identity while recording the reason and the predecessor attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "fence",
      "title": "Predecessor authority",
      "summary": "The API rejects stale writes by lease, epoch or generation. It asks the runner to stop **only the named invocation or attempt**.",
      "detail": "An expired lease or revised continuation blocks stale callbacks. Exact invocation or attempt identity scopes the stop request.",
      "icon": "code",
      "service": {
        "provider": "API + trusted runner"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "exit",
      "title": "Exit evidence",
      "summary": "The API confirms exit and settlement against the **attempt ID or execution nonce** before another worker takes over.",
      "detail": "The API matches exit evidence to the tracked invocation or attempt before allowing successor execution.",
      "service": {
        "provider": "Runner receipt + API reconciliation"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "effects",
      "title": "Retained effects",
      "summary": "Recovery checks the **saved checkpoint** and operation receipts to see which results the next attempt can reuse.",
      "detail": "The next attempt can reuse verified results. An uncertain external effect must be reconciled before repeating it.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "successor",
      "title": "Successor attempt",
      "summary": "A **fresh attempt** resumes the existing task under a new execution identity. The original permissions and limits still apply.",
      "detail": "The next attempt receives the correction or a recovery instruction and retains the original task’s authority and applied limits.",
      "icon": "code",
      "service": {
        "provider": "Eligible participant"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "unresolved",
      "title": "Uncertain operation",
      "summary": "A lost reply leaves the outcome unknown. **Verify the result** before retrying the operation.",
      "detail": "A lost response does not establish that the external request failed. Recovery can keep verified work while waiting for evidence.",
      "service": {
        "provider": "API operation state"
      },
      "position": {
        "x": 880,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    }
  ],
  "edges": [
    {
      "source": "correction",
      "target": "fence",
      "kind": "forward",
      "label": "Record change"
    },
    {
      "source": "fence",
      "target": "exit",
      "kind": "forward",
      "label": "Stop request",
      "bidirectional": true
    },
    {
      "source": "exit",
      "target": "effects",
      "kind": "forward",
      "label": "Verify effects"
    },
    {
      "source": "effects",
      "target": "successor",
      "kind": "forward",
      "label": "Resume"
    },
    {
      "source": "effects",
      "target": "unresolved",
      "kind": "forward",
      "label": "Hold for review"
    }
  ],
  "columns": [
    [
      "correction"
    ],
    [
      "fence",
      "successor"
    ],
    [
      "exit",
      "effects",
      "unresolved"
    ]
  ]
}
```

The runner interrupts the named attempt or stops the workload if the harness cannot interrupt it. Before a replacement starts, the API reconciles the prior execution with its exit evidence. The new attempt receives the correction and the predecessor's identity. It must inspect saved checkpoints, receipts and any changes already made. A lost response to an external request leaves its outcome uncertain, so repeating it can duplicate an effect.

## Changing the lead

Lixpi is the default lead. A workspace with a signed-in launch profile can also start with Codex or Claude Code as lead. Within a running session, an available external participant needs a live binding and a reported model ID for manual promotion. Promotion checks the expected lead revision so two competing choices cannot both take effect. The new lead handles future routing and lead-only actions. Active assignments retain their own ownership checks.

If the lead disappears, the session's recovery policy can pause coordination or allow takeover after the grace period and predecessor checks. The API considers availability, permitted harnesses and model tiers. Launching a replacement also requires a grant. The new lead can recover the task history, outstanding assignments and reports without copying the old lead's private process memory.

A harness can also start children internally. Lixpi can show verified child activity under its parent, with partial history when that is all the harness exposes. Only a registered session participant can receive an independent Lixpi assignment, hold its grant and submit its own session report. The [Capabilities](./capabilities.md) page explains how the API decides which operations each participant may perform.
