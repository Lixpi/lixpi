# Swarms

A **swarm** is a group of participants working on the same question in one [agent session](./agent-orchestration.md). The lead decides which questions can be answered independently and which answers depend on earlier work. Lixpi records those dependencies, lets available participants work in parallel and collects their reports.

Suppose a benchmark score rose from **80% to 88.9%**. The run records can tell us how many answers were correct. The scoring export can tell us which cases counted. The scoring code shows how the evaluator selected those cases. Giving each question to a different participant lets the team check all three sources at once.

## How the lead divides the work

The lead gives each reviewer the same two run IDs and a different source to check. It also tells the analyst to calculate both scores using the original set of cases. The API tracks which reports are still missing, so the analyst can take other work while it waits.

```lixpi-canvas
{
  "title": "Three reviews, one comparison",
  "description": "The lead assigns three reviews and a comparison. Each reviewer sends a report to the API. The arrows show which reports the API must save before it releases the comparison to the analyst.",
  "nodes": [
    {
      "id": "lead",
      "title": "Lixpi lead",
      "summary": "The lead assigns **three reviews** and asks an analyst to compare both runs once all three reports arrive.",
      "detail": "The lead records the original question and creates the review tasks before referring to them in the comparison task.",
      "service": { "provider": "Investigation plan" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "lixpi",
      "title": "Lixpi worker",
      "summary": "Both runs attempted **100 cases** and answered 80 correctly. The new run logged ten timeouts.",
      "detail": "The worker compares the run IDs, dataset, seeds, evaluation settings and per-case outcomes.",
      "service": { "provider": "Run records" },
      "icon": "lixpi",
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "claude",
      "title": "Claude Code",
      "summary": "The ten timed-out cases appear in the input list but are **missing from the scored set**.",
      "detail": "Claude Code compares the input case IDs with the rows in the scoring export and reports which IDs disappeared.",
      "service": { "provider": "Sample selection" },
      "icon": "code",
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "codex",
      "title": "Codex",
      "summary": "The new scorer **filters out timeouts** before dividing correct answers by the case count.",
      "detail": "Codex compares the two recorded revisions in a read-only checkout and locates the change in the denominator.",
      "service": { "provider": "Scoring code" },
      "icon": "code",
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "reports",
      "title": "Comparison task",
      "summary": "The API waits for **all three reports**, then dispatches the analyst. It reports 80 correct out of 100 in both runs to the lead.",
      "detail": "The API fixes the input report sequences at release. The analyst sends a separate report to the lead, who answers the researcher.",
      "service": { "provider": "Session API and Lixpi analyst" },
      "icon": "lixpi",
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "lead", "target": "lixpi", "kind": "forward", "label": "Run IDs" },
    { "source": "lead", "target": "claude", "kind": "forward", "label": "Case lists" },
    { "source": "lead", "target": "codex", "kind": "forward", "label": "Revisions" },
    { "source": "lixpi", "target": "reports", "kind": "forward", "label": "80 correct" },
    { "source": "claude", "target": "reports", "kind": "forward", "label": "10 omitted" },
    { "source": "codex", "target": "reports", "kind": "forward", "label": "Scoring rule" }
  ],
  "columns": [["lead"], ["lixpi", "claude", "codex"], ["reports"]]
}
```

In this example the first scorer counted all 100 cases. The second counted only 90. Dividing 80 by 90 gives 88.9% after rounding. Counting the ten timeouts as failures gives **80 out of 100 in both runs**. The analyst reports that finding to the lead. The lead can explain to the researcher why the published scores alone do not establish an improvement.

## What makes an assignment independent

A person or the current lead can create a top-level task. The assignment names a participant, a goal and the limits on inputs and actions. The API checks the session generation, the assigner's authority and the recipient's eligibility. An agent cannot delegate a task to itself. That is why the lead gives the comparison to another participant.

The two Lixpi workers can use the same [harness](./agent-harnesses.md) while keeping separate conversations, active runs, scratch space and checkpoints. Codex and Claude Code can use their own accounts and machines. The parent session keeps the tasks, delivery instructions, attempts and reports. No worker has to read another's private conversation.

### How the API chooses who can start

The assignment can propose a range of model tiers and explain why the work needs them. If the assigner omits the range or requests review, the task waits in `awaiting-review`. An independent participant assesses the task and supplies the range. The API checks the worker against that range. The session profile limits which model classes can take the task and in what order to try them.

Different participants can run concurrently. A participant takes eligible work from its own queue. A comparison waiting for reports can yield to a later request, so the researcher can ask the analyst a direct question while the reviews run. If the requested participant is busy, an assignment marked `independent` can request another participant using the same harness. The API can reserve the helper and record its task in the same transaction. Launch permissions, helper limits, available account slots and runner capacity still apply.

### When a reviewer needs help

A participant can split its own open assignment into subtasks. A [tool-enabled harness](./agent-harnesses.md#claude-code-codex-and-custom-harnesses) can reach another participant, an installed domain expert or another workspace conversation when its grant permits that route.

```lixpi-canvas
{
  "title": "Who can report to the session?",
  "description": "Start at the Codex reviewer. A Lixpi helper gets an assignment through the session API. A native child works inside Codex. With either choice, Codex still owes the lead the original review.",
  "nodes": [
    {
      "id": "helper",
      "title": "Lixpi helper",
      "summary": "The helper checks the commit under **its own grant**. The API assigns its report a number.",
      "detail": "The API registers the helper as a participant. The lead still expects the original code review from Codex.",
      "service": { "provider": "Session participant" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "reviewer",
      "title": "Codex reviewer",
      "summary": "Codex asks for help matching a **commit to a run**. It still owns the scoring review.",
      "detail": "The Codex participant can use the session delegation tool when its active attempt permits that operation.",
      "service": { "provider": "Open scoring review" },
      "icon": "code",
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "child",
      "title": "Codex child",
      "summary": "The child tells **Codex** what it found. Its activity can appear under Codex, but it has no session report.",
      "detail": "The native thread has no independent Lixpi assignment, grant or session commands. Its observed history can be incomplete.",
      "service": { "provider": "Native thread" },
      "icon": "code",
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "delegate",
      "title": "Delegate a subtask",
      "summary": "The API registers a **session task** and returns a reference to the helper's report when it is ready.",
      "detail": "The active Codex assignment needs a built-in parent with funding under the same workspace user. The helper works within that allocation.",
      "service": { "provider": "Application API" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "review",
      "title": "Submit the review",
      "summary": "Codex uses the finding in **its own report**. The API checks the attempt and records the scoring review.",
      "detail": "Neither the helper's report nor the native child's finding can satisfy a dependency on the original scoring review.",
      "service": { "provider": "Application API" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "lead",
      "title": "Lixpi lead",
      "summary": "The lead receives a **report reference** and can read the scoring review from the session.",
      "detail": "A completed scoring review can also release another task that lists it as a prerequisite.",
      "service": { "provider": "Original assigner" },
      "icon": "lixpi",
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "reviewer", "target": "delegate", "kind": "forward", "label": "Task and notice", "bidirectional": true },
    { "source": "delegate", "target": "helper", "kind": "forward", "label": "Task and report", "bidirectional": true },
    { "source": "reviewer", "target": "child", "kind": "forward", "label": "Ask and reply", "bidirectional": true },
    { "source": "reviewer", "target": "review", "kind": "forward", "label": "Code review" },
    { "source": "review", "target": "lead", "kind": "forward", "label": "Notify" }
  ],
  "columns": [["delegate", "helper"], ["reviewer", "review"], ["child", "lead"]]
}
```

For a paid Lixpi helper, Codex needs an active assignment funded by a built-in parent under the same workspace user. The helper draws on that allocation and inherits the parent's [limits on sources, tools and files](./capabilities.md#context-and-delegated-authority). It can perform private scratch calculations even on a read-only review.

Native children work inside the parent harness. The workspace controls this option separately for Codex and Claude Code. Lixpi displays the parent relationship once the adapter verifies it. The available history can be partial. Only a registered session participant can take an independent Lixpi assignment and submit its own session report.

## How reports become inputs

The lead creates the three review tasks first. It then supplies the comparison task with `originalQuestion` and `requiredReportTaskIds`. Every prerequisite has to exist already and belong to the same assigner and session generation. Requiring earlier tasks prevents circular dependencies.

The **task ID** stays fixed across retries. Each **attempt** has a worker, a lease and a grant. When a worker finishes, the API checks that the participant and attempt still match and that the owner, epoch and lease are current. One transaction saves the completion receipt, an immutable numbered report and an instruction to notify the assigner.

### What happens as reports arrive

Suppose the case review finishes first and the code review needs a retry. The lead listed the run, case and code reviews in that order. The example report numbers show how the arrival order can differ.

| Event | Accepted evidence | Comparison task |
| --- | --- | --- |
| Claude Code finishes | Case review, report 12 | Waiting for run records and scoring code |
| The Lixpi worker finishes | Run review, report 15 | Waiting for scoring code |
| Codex loses its connection | No new report | Still waiting. The first two findings remain available. |
| The replacement completes the review | Code review, report 19 | Ready with reports 15, 12 and 19 in prerequisite order |

```lixpi-canvas
{
  "title": "Why the analyst can start while the lead is busy",
  "description": "Start at report 19. The API can release the comparison as soon as all three reports exist. It can also queue a notice for the lead. The analyst's own report follows the same notification path when the comparison finishes.",
  "nodes": [
    {
      "id": "report",
      "title": "Code report 19",
      "summary": "The API accepts the **last missing report** on the scorer. Run report 15 and case report 12 are already saved.",
      "detail": "The task now references report 19. The same transaction records completion and requests delivery to the assigner.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "Session in DynamoDB" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "inputs",
      "title": "Fixed inputs",
      "summary": "The API pairs each task with its report in **prerequisite order**. The numbers are 15, 12 and 19.",
      "detail": "A retry or a replacement writer sees the same reports in the same order. Later findings cannot replace those inputs.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Workflow in the API" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "writer",
      "title": "Lixpi analyst",
      "summary": "The analyst compares the runs on **100 cases**. Both scores are 80% when timeouts count as failures.",
      "detail": "The comparison is a separate assignment. It can start as soon as its inputs and execution capacity are available.",
      "service": { "provider": "Comparison task" },
      "icon": "lixpi",
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "notice",
      "title": "Report inbox",
      "summary": "The inbox holds **report references** for the lead, even if the lead is busy when either notice arrives.",
      "detail": "An available participant can collect several notices in one turn. The API retains the references while delivery waits.",
      "service": { "provider": "Assigning participant" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "lead",
      "title": "Answer the researcher",
      "summary": "The lead explains in chat why **excluding ten timeouts** raised the score from 80% to 88.9%.",
      "detail": "A reply to the researcher enters the conversation transcript. Acknowledging a notification alone does not generate an answer.",
      "service": { "provider": "Shared conversation" },
      "icon": "lixpi",
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "commit",
      "title": "Comparison report",
      "summary": "The API verifies the analyst's attempt, saves a **separate report** and queues a notice for the lead.",
      "detail": "The comparison has its own task and report sequence. It cannot overwrite any of its three inputs.",
      "service": { "provider": "Application API" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "pickup",
      "title": "Read the reports",
      "summary": "Once free, the lead collects the **references** and reads the reports. The comparison may arrive in a later turn.",
      "detail": "The lead can page through the references in a pickup and read each report by task and report sequence.",
      "service": { "provider": "Lixpi lead" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 2 }
    }
  ],
  "edges": [
    { "source": "report", "target": "inputs", "kind": "forward", "label": "All three ready" },
    { "source": "inputs", "target": "writer", "kind": "forward", "label": "Fixed inputs" },
    { "source": "writer", "target": "commit", "kind": "forward", "label": "Comparison" },
    { "source": "report", "target": "notice", "kind": "forward", "label": "Code notice" },
    { "source": "commit", "target": "notice", "kind": "forward", "label": "Report notice" },
    { "source": "notice", "target": "pickup", "kind": "forward", "label": "When free" },
    { "source": "pickup", "target": "lead", "kind": "forward", "label": "Findings" }
  ],
  "columns": [["report", "notice", "pickup"], ["inputs", "lead"], ["writer", "commit"]]
}
```

The API **pins each prerequisite task ID to its report sequence** the first time the complete set is ready. The analyst can retry or move to another runner and still read the same evidence. To compare revised findings, the lead can create a new comparison task.

The assignment includes whole report summaries in prerequisite order up to a 48 KiB limit. Suppose reports 15 and 12 fit but 19 would exceed the limit. The analyst can page through the pinned references with `list_workflow_inputs` and retrieve report 19 with `read_session_report`. If an external analyst lacks the necessary Model Context Protocol (MCP) tools, the API can choose a capable replacement or leave the task waiting. Other eligible work can still proceed.

The lead's inbox can collect several notices for one pickup turn. The lead can read the references a page at a time. If an assigner leaves, the current lead can receive the outstanding reports. A direct reply appears in the transcript. Only a committed task report satisfies a declared dependency.

## Corrections during execution

Suppose the researcher spots the wrong commit ID while Codex is reviewing the scorer. A person, the lead or the assigner can correct that open task without discarding the run and case reviews.

- **Still queued.** The API attaches the correction to the existing task. The first attempt receives the new instructions.
- **Already running.** The API records the correction and asks the runner to interrupt that specific attempt. The replacement waits for the old attempt to settle. If the old result arrives during the interruption, the API can retain a provisional summary. That summary cannot count as report 19 or release the comparison.
- **Ready for another attempt.** After the required [exit and ownership checks](./agent-harnesses.md#when-execution-stops), the successor receives the correction and the predecessor's identity. It must verify any previous effects against accessible records and leave unverifiable outcomes unresolved.

A quota limit can also interrupt a review. If the reviewer's account runs out of quota, the API can keep that account waiting and give a linked attempt to another worker in the same verified tier. The comparison still requires the code review. It can use the replacement's report alongside the other two accepted findings.

## Changing the lead

A worker replacement changes who performs one task. A lead change affects who receives future requests and who can coordinate the team. Lixpi is the default lead. A workspace with a signed-in launch profile can also start with Claude Code or Codex in that role.

An editor chooses the lead on the **workspace Agents canvas**. If work is active, the editor can let it finish or request an interruption. The API rechecks the affected work and the editor's authority before issuing stop requests. New messages can wait in the chat queue while the change takes effect. A message already accepted for a named participant keeps its recipient.

An empty chat needs no running agent. When the first message needs an external lead, the API checks the chat owner's profile and runner access. It can reuse a matching live binding or prepare one. Before promoting a participant it verifies the binding, reported model and expected lead revision. If the owner has no eligible profile, the chat reports the lead as unavailable.

```lixpi-canvas
{
  "title": "If the lead loses contact",
  "description": "Start with the lost connection. A reconnect within the grace period can preserve the original attempt. After that, the owner's policy governs promotion. The API checks unfinished operations separately.",
  "nodes": [
    {
      "id": "loss",
      "title": "Lost connection",
      "summary": "The API tracks the missing lead during a **grace period**. The reports stay in the session.",
      "detail": "The API records which participant and runner binding it is recovering. A temporary loss of contact does not assign work to a new lead.",
      "service": { "provider": "Codex lead" },
      "icon": "code",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "policy",
      "title": "Recovery policy",
      "summary": "If the lead stays unavailable, the saved policy can **pause** recovery or allow takeover.",
      "detail": "The service checks the policy again before automatic promotion. A change to pause can stop an automatic takeover.",
      "service": { "provider": "Conversation owner" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "takeover",
      "title": "Find a successor",
      "summary": "The API looks for an available participant with an eligible **harness and model tier**.",
      "detail": "With no eligible participant the session can wait or seek an authorized launch. Promotion advances the lead revision.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Session coordination" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "resume",
      "title": "Original lead",
      "summary": "The same attempt can resume if the lead returns and **no stop is pending**.",
      "detail": "A stop that already needs confirmation must still be reconciled. Reconnecting after a promotion does not reverse the decision.",
      "service": { "provider": "Within grace" },
      "icon": "code",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "pause",
      "title": "Wait for the owner",
      "summary": "The API holds off on **automatic promotion** while the owner decides how to proceed.",
      "detail": "A stop the runner already confirmed can still settle its original attempt. The pause policy blocks new automatic takeover actions.",
      "service": { "provider": "Paused recovery" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "work",
      "title": "Check earlier effects",
      "summary": "The successor checks what the old attempt did before retrying a change. **Unknown outcomes** stay unresolved.",
      "detail": "An unresolved operation can stay in outcome-unknown after promotion. The successor needs eligibility and evidence to continue the work.",
      "service": { "provider": "Previous attempt" },
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "wait",
      "title": "Wait for a candidate",
      "summary": "Without a match, the API can wait or request an **authorized launch** and check again.",
      "detail": "The API checks the current recovery policy again before promoting a candidate. Launch limits still apply.",
      "service": { "provider": "Session coordination" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "promote",
      "title": "Promote the successor",
      "summary": "The API changes the **lead** and advances its revision. Reconnecting cannot undo the promotion.",
      "detail": "The new lead can inspect session activity and use a pickup reference for outstanding reports assigned by a participant who left.",
      "service": { "provider": "Application API" },
      "grid": { "column": 1, "row": 2 }
    }
  ],
  "edges": [
    { "source": "loss", "target": "policy", "kind": "forward", "label": "Grace expires" },
    { "source": "loss", "target": "resume", "kind": "forward", "label": "Reconnect" },
    { "source": "policy", "target": "pause", "kind": "forward", "label": "Pause" },
    { "source": "policy", "target": "takeover", "kind": "forward", "label": "Takeover" },
    { "source": "takeover", "target": "wait", "kind": "forward", "label": "Wait and retry", "bidirectional": true },
    { "source": "takeover", "target": "promote", "kind": "forward", "label": "Eligible" },
    { "source": "promote", "target": "work", "kind": "forward", "label": "Reconcile" }
  ],
  "columns": [["loss", "resume"], ["policy", "takeover", "promote"], ["pause", "wait", "work"]]
}
```

A takeover can wait for an eligible participant or an authorized launch. Even after promotion, an earlier operation can still have an unknown outcome. Promotion lets the successor inspect session activity. For outstanding reports addressed to an assigner who left, the API gives the new lead a pickup reference. The lead uses that reference to retrieve the report text. It must still check the earlier attempt before repeating a change. The successor stays in charge even if the previous lead reconnects.
