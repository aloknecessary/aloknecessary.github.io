---
title: "Why Durable Execution Exists"
date: 2026-12-14
last_modified_at: 2026-12-14T13:07:19+05:30
author: Alok Ranjan Daftuar
description: "A status column, a queue and a cron job is a workflow engine you built by accident. The crash window that breaks it, what durable execution actually guarantees (and what it doesn't), the same workflow on AWS and Azure, and when not to adopt one."
excerpt: "Most teams already run a workflow engine: a status column, a queue, a worker and a sweeper. It records outcomes but cannot protect the run itself. Here is the crash window that breaks it, and what durable execution changes."
keywords: "durable execution, workflow orchestration, lambda durable functions, azure durable functions, step functions, temporal, durable task scheduler, saga, idempotency, long-running workflows"
twitter_card: "summary_large_image"
categories:
  - distributed-systems
tags: [durable-execution, workflow-orchestration, saga, step-functions, lambda-durable-functions, azure-durable-functions, temporal, idempotency]
subcategory: reliability
series: "Durable Execution"
series_order: 1
---

Ask a team whether they need a workflow engine and the answer is usually "we already have one." It is a status column on the orders table, a queue, a worker, and a cron job that retries anything that looks stuck. That answer is honest, and for the first few months it is correct.

The trouble starts when the workflow grows a wait, a human approval, a second external system, or a requirement to explain what happened to order 4817 last Tuesday. The assumption that fails is that a workflow is just state plus retries. A workflow is a **program whose execution has to survive the process running it**, and a status column records the outcome of that execution without protecting it.

---

## The workflow you already built

Most hand-built workflows converge on the same shape:

```text
 API ──▶ orders table (status) ──▶ queue ──▶ worker ──▶ payment / stock / shipping APIs
              ▲                                │
              └────────── cron sweeper ◀───────┘   (retries anything stuck)
```

Each part quietly does a job that a workflow needs. The table below lists those jobs and where each one breaks.

| Job | Typical mechanism | Where it breaks |
| --- | --- | --- |
| Remember progress | A `status` column | The status update and the external call are separate writes, so they can disagree |
| Retry failures | Queue redelivery or a sweeper | Each step gets its own ad hoc policy, and blind retries repeat side effects |
| Wait for time | Polling `WHERE due_at < now()` | Polling cost, drift, and no owner for the timers |
| Wait for an event | Extra statuses plus a callback endpoint | The event and its timeout race each other |
| Survive a crash or deploy | A lease column plus a sweeper | A lease that expires during slow work lets two workers run the same order |
| Explain what happened | Logs | The timeline has to be reconstructed after the fact |

None of these is hard in isolation. The cost comes from owning all six, consistently, forever.

---

## The crash window

Here is a fulfilment flow written the way most of us would write it:

```ts
await paymentService.charge(order);          // A: card charged
await db.markPaid(order.id);                 // B: status = PAID
await inventoryService.reserve(order);       // C: stock reserved
await db.markReserved(order.id);             // D: status = RESERVED
```

It reads as if it were one atomic unit, but a process can die between any two lines. That is [partial failure](/blogs/designing_for_partial_failure/) at the smallest scale, and the sweeper has to cope with every gap:

| Process dies after | State in the database | What a naive retry does |
| --- | --- | --- |
| A, before B | `PENDING` | Charges the card a second time |
| B, before C | `PAID` | Nothing, unless the sweeper also scans `PAID` rows, so the order sits there |
| C, before D | `PAID` | Reserves stock again, or leaks the first reservation |

Lines A and B are a [dual write](/blogs/dual-write-problem-in-event-driven-architecture/): an external side effect and a database update that cannot be made atomic. The usual fixes are idempotency keys on every call (the subject of [the idempotency article](/blogs/idempotency-distributed-systems/)), more statuses, and a sweeper query that knows which statuses are safe to retry:

```sql
-- The "sweeper": claim rows that look abandoned
UPDATE orders
SET    locked_by = $1, locked_at = now()
WHERE  id IN (
  SELECT id FROM orders
  WHERE  status IN ('PENDING', 'PAID')
    AND  (locked_at IS NULL OR locked_at < now() - interval '5 minutes')
  ORDER  BY updated_at
  LIMIT  50
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
```

This works, and it contains a subtle flaw. The five-minute lease assumes work never takes longer than five minutes. When a payment provider is slow, the lease expires while the first worker is still running, and a second worker picks up the same order. You fix it with a longer lease, then heartbeats, then fencing, and by then you are building a workflow engine one incident at a time.

Add a three-day wait for manual review and the status enum doubles, the sweeper learns about due dates, and the transition rules live in nobody's head. Every concern in the table above eventually gets its own column and its own cron job.

---

## What durable execution actually is

Durable execution changes what gets persisted. A normal system saves **data** and loses the execution when the process dies. A durable system saves the **progress of the execution itself**, so that after a crash, restart or deploy your function resumes instead of starting over.

There are two common models:

- **Replay-based engines** (Temporal, Azure Durable Task and Durable Functions, AWS Lambda durable functions). You write ordinary code. The platform records the result of each completed step in a history. After an interruption it re-runs your function from the top, and every step that already finished returns its recorded result instead of executing again.
- **Declarative state machines** (AWS Step Functions). You describe the flow in Amazon States Language and the service owns the state and the transitions, so there is no replay of your code.

```text
run 1:  charge ✓ recorded    reserve ✓ recorded    wait for approval … ✗ process dies
                                      │
run 2:  charge ↩ cached      reserve ↩ cached      wait for approval … resumes waiting
        (code re-runs from the top; completed steps return stored results)
```

For contrast, here is the declarative style. The flow is data, and retry behavior is a property of each state instead of a loop in your code:

```json
{
  "StartAt": "ChargeCard",
  "States": {
    "ChargeCard": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Parameters": { "FunctionName": "charge-card", "Payload.$": "$" },
      "Retry": [{ "ErrorEquals": ["States.TaskFailed"], "IntervalSeconds": 2, "MaxAttempts": 5, "BackoffRate": 2.0 }],
      "Next": "ReserveStock"
    },
    "ReserveStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Parameters": { "FunctionName": "reserve-stock", "Payload.$": "$" },
      "End": true
    }
  }
}
```

The trade-off between the two styles is a recurring theme in this space. Code-based engines let you use your language's loops, conditionals and libraries, and a declarative engine keeps the flow visible as a diagram at the cost of expressiveness.

### What it guarantees, and what it does not

The guarantee is that **progress survives**. A completed step is not repeated, and a pending wait is not lost, however many times the process is replaced.

It is not a guarantee that a side effect happens exactly once. If a worker charges the card and dies before the engine records the result, the step runs again. Lambda's durable execution SDK makes the trade-off explicit. Steps are at-least-once by default, and a step can instead be configured for at-most-once semantics, in which case a step interrupted before its result was checkpointed is not re-run: the SDK fails it with a `StepInterruptedError` instead. Whichever behavior you choose, the activity underneath must still be safe to retry, which is why idempotency does not go away. What goes away is the machinery around it: the sweeper, the leases, and the status choreography.

---

## The same workflow on two clouds

The shape is the same everywhere: ordinary control flow, with each side effect in a recorded step.

**AWS: Lambda durable functions (TypeScript)**

```ts
import { DurableContext, withDurableExecution } from "@aws/durable-execution-sdk-js";

export const handler = withDurableExecution(
  async (event: { orderId: string; amount: number }, context: DurableContext) => {
    await context.step("charge-card", async () =>
      paymentService.charge(event.orderId, event.amount));

    await context.step("reserve-stock", async () =>
      inventoryService.reserve(event.orderId));

    const shipment = await context.step("create-shipment", async () =>
      shippingService.createShipment(event.orderId));

    return { orderId: event.orderId, status: "COMPLETED", tracking: shipment.trackingNumber };
  },
);
```

On a restart, Lambda replays the handler and returns the stored result for every named step that already completed. Wait operations suspend execution without compute charges, which matters once a process spends days waiting instead of seconds, and a single durable execution can run for up to a year.

**Azure: Durable Functions (C#, isolated worker)**

```csharp
[Function(nameof(FulfilOrder))]
public static async Task<string> FulfilOrder(
    [OrchestrationTrigger] TaskOrchestrationContext context)
{
    var order = context.GetInput<Order>()!;

    await context.CallActivityAsync(nameof(Activities.ChargeCard), order);
    await context.CallActivityAsync(nameof(Activities.ReserveStock), order);

    if (order.NeedsManualReview)
    {
        using var cts = new CancellationTokenSource();
        var decision = context.WaitForExternalEvent<bool>("ReviewDecision");
        var timeout  = context.CreateTimer(context.CurrentUtcDateTime.AddDays(3), cts.Token);

        var winner = await Task.WhenAny(decision, timeout);
        if (winner == timeout) return "ESCALATED";  // three days with no decision, across restarts and deploys
        cts.Cancel();
        if (!decision.Result) return "REJECTED";
    }

    await context.CallActivityAsync(nameof(Activities.ShipOrder), order);
    return "COMPLETED";
}
```

The three-day wait is where the hand-built version gets painful and the durable version stays flat. There is no due-date column, no polling job, and no race between the approval and the timeout, because both are tracked by the engine. Azure offers this through Durable Functions on the Functions runtime. Outside Functions, the same orchestrator model is available through the Durable Task SDKs, which run on Container Apps, AKS, App Service or VMs with the managed Durable Task Scheduler as the backend.

What these snippets do not show is the point: no tables, no sweeper, no lease logic, and no per-step status handling.

---

## What you get, job by job

Revisit the six jobs from the first table:

| Job | In a durable engine |
| --- | --- |
| Remember progress | The engine's history or checkpoints, written as the code runs |
| Retry failures | A declared retry policy per step, with backoff, instead of scattered loops |
| Wait for time | Durable timers or waits that cost nothing while suspended |
| Wait for an event | Signals, external events or callbacks, raced against a timer in ordinary code |
| Survive a crash or deploy | Resume from recorded progress, with no lease to tune |
| Explain what happened | The execution history is the timeline, and most platforms ship a UI for it |

The same mechanism helps wherever a process is slow, expensive and unreliable. An AI agent loop is a good example: each LLM or tool call is costly and can fail midway, so recording completed calls means a crash does not pay for them twice. That is the same checkpointing idea applied to a different kind of step.

---

## What replay asks of your code

Replay has a price, and it is worth knowing before you adopt a code-based engine. Because your function is re-run from the top after every interruption, the code in the workflow body must make the same decisions each time it runs against the same history. Reading the clock, generating a random ID, calling an API directly, or branching on mutable global state can all produce a different answer on the second run, and the engine will notice that the replay no longer matches the recorded history.

The rule that follows is simple to state. Anything that can change between runs belongs inside a step or activity, whose result is recorded once and then replayed from the history. The workflow body only orchestrates, and the steps do the work. The Lambda SDK enforces part of this by checking that each operation's name and type match the checkpoint log during replay, failing with a non-determinism error when they don't, and Azure documents a list of code constraints for orchestrator functions.

This is also why the Azure example above reads `context.CurrentUtcDateTime` instead of `DateTime.UtcNow`: the first value is recorded and stable across replays, and the second is not. Declarative engines such as Step Functions sidestep the issue because no user code is replayed, which is one of the real trade-offs when choosing between the two styles.

---

## What durable execution does not remove

Three pieces of work stay with you.

**Idempotent side effects.** As described above, steps are at-least-once by default. Pass a stable idempotency key (the order ID plus the step name works well) to every external call.

**Idempotent starts.** Starting a workflow is itself a dual write: the API commits the order row, then asks the engine to start. If the process dies between the two, you have an order with no workflow. Give each workflow a business key as its ID, such as the order ID, so that duplicate starts collapse into one. Temporal's workflow ID and Durable Task's instance ID work this way, and Lambda durable functions treat the execution name as an idempotency key: a repeated start with the same name and payload returns the existing execution instead of creating a second one. One caveat on Lambda: event source mappings don't pass an execution name, so a queue-triggered durable function needs its own deduplication or a small dispatcher function that supplies the name. Pair that with the outbox pattern from the dual write article if the start must be tied to a database transaction.

**Events across service boundaries.** A durable workflow coordinates steps inside one owner's boundary. It does not replace the messaging between services. The orchestrator in [the saga article](/blogs/saga-orchestration-vs-choreography/) is exactly the kind of component this makes crash-safe, but the events it publishes and consumes still travel through the brokers discussed in [Queue vs Topic vs Log](/blogs/queue-vs-topic-vs-log-picking-the-broker/). Choreography remains the right fit for loosely coupled reactions with no single owner.

---

## When not to adopt one

Durable execution has a cost. Every step is checkpointed, so each one adds latency and, on managed platforms, a billable unit. The tool is wrong when the process is simpler than the machinery.

| Your process | Better fit |
| --- | --- |
| One step, idempotent, retry on failure | Queue and worker, with a DLQ |
| Time-based trigger with no per-instance state | Scheduled job |
| Continuous high-volume transformation | Stream processor |
| Several steps with side effects, waits, humans or compensation, living minutes to months | **Durable workflow** |

A useful test: if you can explain the process as "do this, and if it fails, do it again," you probably do not need an engine. If you catch yourself adding a status, a timer column or a second sweeper, you probably do.

---

> 📌 **Key Takeaway:** A workflow is a program whose execution must outlive the process that runs it. A status column, a queue and a sweeper record outcomes but cannot protect the run itself, and every incident grows them closer to a workflow engine you never designed. Durable execution persists the progress of the execution, so crashes, waits and deploys stop being special cases. It does not make side effects exactly-once, so idempotent steps and idempotent starts remain your job.
