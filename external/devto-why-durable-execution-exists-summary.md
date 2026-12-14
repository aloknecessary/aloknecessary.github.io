---
title: "Why Durable Execution Exists"
published: false
description: A status column, a queue and a sweeper is a workflow engine you built by accident. Here is the crash window that breaks it and what durable execution changes.
tags: distributedsystems, architecture, aws, azure
canonical_url: https://aloknecessary.in/blogs/why-durable-execution-exists/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a long-running workflow surviving a crash. A chain of glowing step nodes runs left to right; one node in the middle flickers as its host process shatters into fragments, while a luminous ribbon of recorded history carries the completed steps forward so the chain resumes on a fresh node. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

Ask a team whether they need a workflow engine and the answer is usually "we already have one." It is a status column on the orders table, a queue, a worker, and a cron job that retries anything that looks stuck. For the first few months that answer is correct.

The trouble starts when the workflow grows a wait, a human approval, a second external system, or a requirement to explain what happened to one order last Tuesday. A workflow is a **program whose execution has to survive the process running it**, and a status column records the outcome of that execution without protecting it.

---

## The workflow you already built

Hand-built workflows converge on the same shape: an orders table with a `status` column, a queue, a worker calling payment, stock and shipping APIs, and a sweeper that retries anything stuck. Each part quietly does a job a workflow needs:

- **Remember progress:** a status column, written separately from the external call it describes
- **Retry failures:** queue redelivery or a sweeper, with ad hoc policies per step
- **Wait for time:** polling `WHERE due_at < now()`
- **Wait for an event:** extra statuses and a callback endpoint, racing a timeout
- **Survive a crash or deploy:** a lease column plus a sweeper
- **Explain what happened:** logs, reconstructed after the fact

None of these is hard on its own. The cost comes from owning all six, consistently, forever.

---

## The crash window

```ts
await paymentService.charge(order);          // A: card charged
await db.markPaid(order.id);                 // B: status = PAID
await inventoryService.reserve(order);       // C: stock reserved
await db.markReserved(order.id);             // D: status = RESERVED
```

A process can die between any two lines. Die after A and a naive retry charges the card twice. Die after B and the order sits at `PAID` unless the sweeper knows to scan for it. Die after C and stock is reserved again or leaked.

Lines A and B are a dual write: an external side effect and a database update that cannot be made atomic. The fixes pile up as idempotency keys, more statuses, and a sweeper that claims rows with a five-minute lease. Then a slow payment provider outlives the lease, a second worker picks up the same order, and you add heartbeats and fencing. At that point you are building a workflow engine one incident at a time.

---

## What durable execution actually is

Durable execution changes what gets persisted. A normal system saves **data** and loses the execution when the process dies. A durable system saves **the progress of the execution itself**, so the function resumes after a crash, restart or deploy instead of starting over.

There are two common models:

- **Replay-based engines** (Temporal, Azure Durable Functions and the Durable Task SDKs, AWS Lambda durable functions). You write ordinary code. Each completed step's result is recorded, and after an interruption the function re-runs from the top while completed steps return their stored results.
- **Declarative state machines** (AWS Step Functions). The flow is described in Amazon States Language, and the service owns state and transitions, so none of your code is replayed.

The guarantee is that **progress survives**. It is not a guarantee that side effects happen exactly once. A step that dies before its result is recorded runs again, so the activity underneath must still be idempotent. What goes away is the machinery around it: the sweeper, the leases and the status choreography.

---

## The same workflow on AWS and Azure

On AWS, Lambda durable functions wrap each side effect in a named, checkpointed step:

```ts
export const handler = withDurableExecution(
  async (event: { orderId: string; amount: number }, context: DurableContext) => {
    await context.step("charge-card", async () =>
      paymentService.charge(event.orderId, event.amount));
    await context.step("reserve-stock", async () =>
      inventoryService.reserve(event.orderId));
    // ...
  },
);
```

On Azure, a Durable Functions orchestrator can wait three days for a manual review decision, raced against a durable timer, with no due-date column and no polling job. The wait survives restarts and deploys because the engine tracks both the event and the timer. Waits on Lambda durable functions suspend without compute charges, and a single execution can run for up to a year.

---

## What it does not remove

- **Idempotent side effects.** Steps are at-least-once by default, so pass a stable idempotency key (order ID plus step name) to every external call.
- **Idempotent starts.** Starting a workflow is itself a dual write. Use a business key as the workflow ID or execution name so duplicate starts collapse into one.
- **Messaging between services.** A durable workflow makes an orchestrator crash-safe, but events between services still travel through brokers, and choreography still fits loosely coupled reactions with no single owner.

If you can describe the process as "do this, and if it fails, do it again," a queue and a worker with a DLQ is enough. If you catch yourself adding a status, a timer column or a second sweeper, you probably need an engine.

---

## Read the Full Article

This summary covers the core argument. The full article, the first in the Durable Execution series, goes further:

- The full crash-window table and the lease-expiry flaw in the sweeper query
- A side-by-side of replay-based engines and a Step Functions state machine, including retry policies as data
- Complete AWS (TypeScript) and Azure (C#, isolated worker) examples, including the three-day review timeout
- What replay asks of your code, and why `context.CurrentUtcDateTime` replaces `DateTime.UtcNow`
- At-least-once versus at-most-once step semantics, and idempotent starts on each platform
- When not to adopt a durable engine, and what to use instead

**👉 [Why Durable Execution Exists — Full Article](https://aloknecessary.in/blogs/why-durable-execution-exists/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=why-durable-execution-exists)**
