---
title: "Poison Messages, DLQs and Safe Replay"
date: 2026-12-11
last_modified_at: 2026-12-11T12:35:11+05:30
author: Alok Ranjan Daftuar
description: "A dead-letter queue is not a safety net — it is an operational queue that needs classification, alerting, and a replay procedure. Retry topologies, DLQ mechanics on SQS, Service Bus and Kafka, safe redrive and replay, and the numbered takeaways for the whole Event-Driven Systems series."
excerpt: "The DLQ held eight thousand perfectly valid messages that someone had to redrive by hand that night. A dead-letter queue needs classification, alerting, and a safe replay procedure — not just a maxReceiveCount."
keywords: "dead letter queue, poison message, dlq replay, sqs redrive, service bus dead letter, kafka retry topics, event-driven architecture, idempotent consumer"
twitter_card: "summary_large_image"
categories: [distributed-systems]
tags: [event-driven-architecture, dead-letter-queue, retries, replay, poison-message, sqs, service-bus, kafka]
subcategory: event-driven
series: "Event-Driven Systems"
series_order: 5
---

The downstream payment API went down for twelve minutes. The consumers did what they were configured to do: each message failed, became visible again after 30 seconds, and failed again. With `maxReceiveCount` set to 5, every message that arrived during the outage was in the dead-letter queue within three minutes. When the API recovered, the main queue was healthy and empty, and the DLQ held eight thousand perfectly valid messages that someone had to redrive by hand that night.

The assumption that failed is "a DLQ means we never lose a message." That is true, and it is the least interesting thing a DLQ does. A DLQ is a **second queue with its own operational cost**: it needs to receive the right messages, tell you why they are there, alert someone, and have a safe way back. Teams that skip those four things end up with a graveyard that nobody reads until a customer asks where their refund went.

---

## Poison versus transient: classify, don't just count

A retry count cannot tell the difference between a message that is bad and a system that is unavailable. Counting attempts treated the outage above as eight thousand bad messages. The consumer has to classify the failure:

| Failure | Example | Correct handling |
| --- | --- | --- |
| Transient | Timeout, HTTP 503, deadlock, throttling | Retry with backoff; do not count against the DLQ budget as quickly |
| Permanent (poison) | Malformed JSON, schema violation, failed business validation | Straight to the DLQ; retrying will never help |
| Systemic | The dependency is down for everyone | Stop consuming (pause), do not burn messages |

What a poison message costs depends on the broker. In a queue, it loops through redelivery until `maxReceiveCount` and steals capacity on the way. In a log such as Kafka, it blocks its partition entirely, since the offset cannot advance past it. In both, classification is what keeps one bad message from becoming an incident.

```ts
class PermanentError extends Error {}

async function handleOrDeadLetter(m: Message) {
  try {
    await process(JSON.parse(m.Body!));
  } catch (e) {
    if (e instanceof PermanentError || e instanceof SyntaxError) {
      // Poison: park it immediately, with context, instead of burning retries.
      await sqs.send(new SendMessageCommand({
        QueueUrl: dlqUrl,
        MessageBody: m.Body!,
        MessageAttributes: {
          errorType:    { DataType: "String", StringValue: e.constructor.name },
          errorMessage: { DataType: "String", StringValue: String(e.message).slice(0, 256) },
          sourceQueue:  { DataType: "String", StringValue: queueName },
        },
      }));
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle! }));
      return;
    }
    throw e; // transient: leave it, the visibility timeout redelivers it
  }
  await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle! }));
}
```

Attaching `errorType` and `errorMessage` matters. A message that arrives in a DLQ through the redrive policy carries no explanation, and whoever opens the queue at 2 a.m. has to reproduce the failure to learn what happened. For the systemic case, the answer is the pause-on-downstream-distress behavior described in [the consumer lag and backpressure article](/blogs/consumer-lag-backpressure-and-keda-autoscaling/): a consumer that stops pulling during an outage never creates the flood.

---

## What each broker gives you

| Broker | Built-in DLQ | Delayed retry | Getting messages back |
| --- | --- | --- | --- |
| SQS | Yes, via redrive policy (`maxReceiveCount`) | `ChangeMessageVisibility`, queue delay | Console redrive or `start-message-move-task`, with a rate cap |
| Service Bus | Yes, a `$deadletterqueue` sub-queue per entity | Scheduled enqueue time | Receive from the sub-queue and resend (see the gotcha below) |
| Kafka / MSK | No | Retry topics you build | Re-publish, or reset offsets |
| Event Hubs | No | Retry event hubs you build | Re-publish, or reset consumer position |
| SNS / EventBridge | Per-subscription or per-target DLQ | Built-in retry policy | Redrive from the DLQ target, or EventBridge archive and replay |

Two details save time. An SQS DLQ must be the same queue type as its source (a FIFO queue needs a FIFO DLQ), and on standard queues the retention clock keeps running from the original enqueue time, so give the DLQ the maximum retention (14 days) or messages can expire sooner than you expect. Service Bus dead-letters on its own for `MaxDeliveryCountExceeded` and expired TTL, and your code can dead-letter explicitly with a reason and description, which is the Service Bus equivalent of the attributes in the snippet above.

---

## Retry topologies: in place, delayed, parked

A good retry design has three stages, each with a different purpose:

1. **In-place retries, few and fast.** Two or three immediate attempts catch blips such as a connection reset. This is just a loop in the handler.
2. **Delayed retries.** For failures that need time (a dependency recovering, a rate limit), push the message back with a delay. SQS uses visibility timeout, Service Bus uses a scheduled enqueue time, and Kafka needs retry topics.
3. **Park.** After the budget is spent, move the message to the DLQ with its context and alert.

Kafka and Event Hubs have no per-message delay, so the usual design is a ladder of retry topics, where a consumer holds each message until its delay has elapsed (by pausing the partition) before processing:

```text
orders ──fail──▶ orders.retry.1m ──fail──▶ orders.retry.10m ──fail──▶ orders.dlq
 (main)           (wait 1 minute)           (wait 10 minutes)          (parked, alerting)
```

The main topic keeps flowing while failed messages wait, so a single bad message never stalls the partition. The price is paid in ordering: once a message leaves the main topic, later events for the same key can overtake it. That is exactly the situation [the ordering article](/blogs/ordering-and-partitioning-in-event-driven-systems/) addresses with a per-entity version check, and it is the reason retry topics without one are a correctness bug, not just a delay.

---

## A DLQ is an operational queue

Messages in a DLQ are failures that need a human or a fix. Treat the queue accordingly:

- **Alert on non-empty.** A DLQ with messages in it is always worth knowing about, so alarm on depth above zero, not on a large threshold.
- **Give it an owner.** Each DLQ maps to a team and a runbook. An unowned DLQ is a graveyard by default.
- **Set retention deliberately.** Messages cannot sit forever. Decide how long you will wait before triage, and what happens to messages past it.

```hcl
resource "aws_cloudwatch_metric_alarm" "billing_dlq_not_empty" {
  alarm_name          = "billing-order-events-dlq-not-empty"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.billing_dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching" # an idle queue can report no data
  alarm_actions       = [aws_sns_topic.ops_alerts.arn]
}
```

On Azure the equivalent is an Azure Monitor alert on the Service Bus dead-lettered messages metric for the queue or subscription. In both cases, pair the alert with a link to the runbook so the on-call engineer lands on instructions instead of an empty console.

---

## Safe replay

Getting messages out of a DLQ is easy. Doing it without causing a second incident takes four things the earlier articles in this series have already built:

- **Idempotent consumers**, so a message that was partly processed before it failed does not apply twice. This is the property from [the idempotency article](/blogs/idempotency-distributed-systems/), and replay is where it pays for itself.
- **Compatible schemas**, so a message parked three weeks ago can still be read. Replay is the moment old-version events meet current code, which is why the [schema evolution article](/blogs/event-schema-evolution-and-consumer-contracts/) recommends transitive compatibility.
- **Order tolerance**, because replayed messages arrive late. Version checks turn "applied out of order" into a detected, handled case.
- **Rate control**, so replay does not slam a dependency that has only just recovered, which is the same lesson as the backpressure section of the lag article.

### SQS: redrive with a cap

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:123456789012:billing-order-events-dlq \
  --max-number-of-messages-per-second 20
```

With no destination given, messages return to the queue they came from. The rate cap is the part to remember. The default is as fast as possible, which is exactly the burst you are trying to avoid.

### Service Bus: resubmit, and watch the fan-out

Resubmitting a dead-lettered message means receiving it from the dead-letter sub-queue and sending it again. The trap is that on a topic, sending goes to the *topic*, so every subscription gets a copy, not just the one whose consumer failed.

```csharp
await using var dlq = client.CreateReceiver("order-events", "billing",
    new ServiceBusReceiverOptions { SubQueue = SubQueue.DeadLetter });
await using var sender = client.CreateSender("order-events");

while (true)
{
    var batch = await dlq.ReceiveMessagesAsync(20, TimeSpan.FromSeconds(5));
    if (batch.Count == 0) break;

    foreach (var dead in batch)
    {
        // Replay only what the fix covers; leave the rest parked for triage.
        if (dead.DeadLetterReason != "DownstreamUnavailable")
        {
            await dlq.AbandonMessageAsync(dead);
            continue;
        }

        var copy = new ServiceBusMessage(dead);                 // clones body and properties
        copy.ApplicationProperties["replayTarget"] = "billing"; // see below
        copy.ApplicationProperties["replayId"] = replayId;      // marks this as a replay
        await sender.SendMessageAsync(copy);
        await dlq.CompleteMessageAsync(dead);                   // remove only after the resend succeeded
        await Task.Delay(TimeSpan.FromMilliseconds(100));       // crude rate cap
    }
}
```

The `replayTarget` property is only useful if the other subscriptions respect it. Give each subscription a rule such as `replayTarget IS NULL OR replayTarget = 'billing'` (with its own name in each), so replays reach only the intended consumer. If duplicate detection is on and the original was sent inside the detection window, set a fresh `MessageId`, or the resend is silently dropped. This is also a quiet advantage of the SNS-to-per-consumer-SQS pattern from [the first article in the series](/blogs/queue-vs-topic-vs-log-picking-the-broker/): a consumer's DLQ redrives into that consumer's own queue, so fan-out duplication cannot happen.

### Kafka and Event Hubs: replay into a new consumer group

Resetting the offsets of a live consumer group rewinds production consumers and reprocesses everything after the chosen point, including messages that were handled correctly. Safer is to replay with a separate group (or into a separate topic), so you control what runs against the replayed data:

```bash
kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --group billing-replay-2026-12 --topic order-events \
  --reset-offsets --to-datetime 2026-12-01T00:00:00.000 --dry-run
```

`--dry-run` prints the plan without applying it, so you can check the target offsets first, and the command applies nothing without `--execute`. For bus-level replay on AWS, EventBridge archive and replay re-sends a time window of events to a bus, and every matching rule fires again, including rules whose targets had already succeeded. Restrict the replay to the specific rules you need.

### Mark replays so side effects can be suppressed

Idempotency protects state, but not every effect is state. An email, an SMS, or a webhook to a partner should not repeat just because the pipeline reprocessed a message. Carry a replay marker (the `replayId` above, as a header or attribute), and let handlers skip external side effects when it is present and the original attempt already completed them.

---

## Two traps worth designing out

**One bad message in a batch.** When a consumer receives messages in batches, failing the whole batch because one message is poison sends the nine good ones back for reprocessing, and they all inch toward the DLQ together. Acknowledge per message instead. With SQS as a Lambda event source, enable `ReportBatchItemFailures` and return only the failed message IDs in `batchItemFailures`. With hand-rolled consumers, delete or complete each message as it succeeds, as the snippets earlier in this article do. Without this, a single malformed message can drag healthy neighbors into the DLQ.

**The redrive loop.** An automated job that moves everything from the DLQ back to the source queue on a schedule feels like self-healing. If the cause is a permanent failure, the same messages fail again, return to the DLQ, and are moved back, forever, burning consumer capacity each round and hiding the real problem. Automated redrive is only safe for failures you have classified as transient, and even then it should have a retry ceiling and a rate limit. For everything else, replay is a deliberate, human-started action, taken after the cause is fixed.

---

## A replay runbook

| Step | Action |
| --- | --- |
| 1. Stop the bleeding | Fix the root cause first. Redriving into the same failure refills the DLQ |
| 2. Triage | Group messages by error reason. Separate "fixed by the deploy" from "genuinely bad" |
| 3. Sample | Replay five to ten messages and verify the outcome end to end |
| 4. Replay at a capped rate | Use the rate limit, watch downstream health and consumer lag |
| 5. Verify | Reconcile counts: replayed in, processed, anything dead-lettered again |
| 6. Close out | Archive or delete what remains, and record why, so the DLQ returns to empty |

---

> 📌 **Key Takeaways from the Event-Driven Systems series**
>
> 1. **Choose the contract before the product.** A queue, a topic and a log differ in who owns a message after delivery. Decide on replay and fan-out first, and let throughput and price pick between products afterwards ([Queue vs Topic vs Log](/blogs/queue-vs-topic-vs-log-picking-the-broker/)).
> 2. **Ordering is a scope, and the scope is your parallelism.** Finish the sentence "in order per what?", key on the aggregate that owns the state, and add a version check because order can still break in producers, rebalances and handlers ([Ordering and Partitioning](/blogs/ordering-and-partitioning-in-event-driven-systems/)).
> 3. **Compatibility is about reader and writer versions across time.** Default to `FULL_TRANSITIVE` for shared events, write tolerant readers, carry the schema version in every message, and treat breaking changes as migrations ([Event Schema Evolution and Contracts](/blogs/event-schema-evolution-and-consumer-contracts/)).
> 4. **Scale on the work waiting, and protect what it calls.** Use lag instead of CPU, set the replica ceiling from the downstream limit, and alert on the age of the oldest message ([Consumer Lag, Backpressure and KEDA Autoscaling](/blogs/consumer-lag-backpressure-and-keda-autoscaling/)).
> 5. **A DLQ is an operational queue, not a safety net.** Classify failures instead of counting attempts, attach context, alert on non-empty, and replay at a capped rate with idempotent consumers and a marker on every replayed message.
