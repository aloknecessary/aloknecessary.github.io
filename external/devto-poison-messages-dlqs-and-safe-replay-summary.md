---
title: "Poison Messages, DLQs and Safe Replay"
published: false
description: A dead-letter queue is not a safety net — it is an operational queue that needs classification, alerting, and a replay procedure.
tags: eventdriven, distributed, kafka, aws
canonical_url: https://aloknecessary.in/blogs/poison-messages-dlqs-and-safe-replay/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a message queue system under failure — glowing message packets flowing along a pipeline, some branching off into a separate dead-letter channel rendered in amber and red, while the main stream continues in electric blue. The dead-letter branch pulses with warning light, suggesting quarantine rather than loss. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, amber, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

The downstream payment API went down for twelve minutes. The consumers did what they were configured to do: each message failed, became visible again after 30 seconds, and failed again. With `maxReceiveCount` set to 5, every message that arrived during the outage was in the dead-letter queue within three minutes. When the API recovered, the main queue was healthy and empty, and the DLQ held eight thousand perfectly valid messages that someone had to redrive by hand that night.

The assumption that failed is "a DLQ means we never lose a message." That is true, and it is the least interesting thing a DLQ does. A DLQ is a second queue with its own operational cost: it needs to receive the right messages, tell you why they are there, alert someone, and have a safe way back.

---

## Classify failures — don't just count retries

A retry count cannot tell the difference between a message that is bad and a system that is unavailable. The consumer has to classify the failure:

| Failure | Example | Correct handling |
| --- | --- | --- |
| Transient | Timeout, HTTP 503, throttling | Retry with backoff |
| Permanent (poison) | Malformed JSON, schema violation | Straight to the DLQ — retrying will never help |
| Systemic | Dependency down for everyone | Stop consuming (pause), do not burn messages |

In a queue, a poison message loops through redelivery until `maxReceiveCount` and steals capacity on the way. In Kafka, it blocks its partition entirely — the offset cannot advance past it. Classification is what keeps one bad message from becoming an incident.

```ts
class PermanentError extends Error {}

async function handleOrDeadLetter(m: Message) {
  try {
    await process(JSON.parse(m.Body!));
  } catch (e) {
    if (e instanceof PermanentError || e instanceof SyntaxError) {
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
    throw e; // transient: leave it, visibility timeout redelivers it
  }
  await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle! }));
}
```

Attaching `errorType` and `errorMessage` matters. A message that arrives via the redrive policy carries no explanation — whoever opens the queue at 2 a.m. has to reproduce the failure to learn what happened.

## Retry topologies: in-place, delayed, parked

A good retry design has three stages:

1. **In-place retries, few and fast** — two or three immediate attempts catch blips like a connection reset
2. **Delayed retries** — for failures that need time (a dependency recovering, a rate limit), push the message back with a delay
3. **Park** — after the budget is spent, move to the DLQ with context and alert

Kafka and Event Hubs have no per-message delay, so the standard design is a ladder of retry topics:

```
orders ──fail──▶ orders.retry.1m ──fail──▶ orders.retry.10m ──fail──▶ orders.dlq
```

The main topic keeps flowing while failed messages wait. The price is ordering: once a message leaves the main topic, later events for the same key can overtake it — which is why retry topics without a per-entity version check are a correctness bug, not just a delay.

## A DLQ is an operational queue

- **Alert on non-empty** — alarm on depth above zero, not a large threshold
- **Give it an owner** — each DLQ maps to a team and a runbook
- **Set retention deliberately** — the retention clock on SQS runs from the original enqueue time; give the DLQ the maximum 14-day retention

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
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.ops_alerts.arn]
}
```

## Safe replay requires four things

Getting messages out of a DLQ is easy. Doing it without causing a second incident requires:

- **Idempotent consumers** — a message partly processed before it failed must not apply twice
- **Compatible schemas** — a message parked three weeks ago must still be readable by current code
- **Order tolerance** — replayed messages arrive late; version checks turn "applied out of order" into a handled case
- **Rate control** — replay must not slam a dependency that has only just recovered

For SQS, the rate cap is the part most teams forget:

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:123456789012:billing-order-events-dlq \
  --max-number-of-messages-per-second 20
```

The default is as fast as possible — exactly the burst you are trying to avoid.

## Two traps worth designing out

**One bad message in a batch** — failing the whole batch because one message is poison sends the nine good ones back for reprocessing, and they all inch toward the DLQ together. With SQS as a Lambda event source, enable `ReportBatchItemFailures` and return only the failed message IDs. Without this, a single malformed message drags healthy neighbors into the DLQ.

**The redrive loop** — an automated job that moves everything from the DLQ back to the source queue on a schedule feels like self-healing. If the cause is permanent, the same messages fail again, return to the DLQ, and are moved back forever, burning consumer capacity each round and hiding the real problem. Automated redrive is only safe for failures classified as transient, with a retry ceiling and a rate limit.

---

## Read the Full Article

The full post covers:

- The complete broker comparison table (SQS, Service Bus, Kafka, Event Hubs, SNS/EventBridge) with DLQ mechanics, delayed retry options, and redrive approaches for each
- The Service Bus replay implementation in C# — including the fan-out trap on topics, the `replayTarget` subscription filter rule, and the `MessageId` duplicate-detection gotcha
- Kafka and Event Hubs replay via a separate consumer group with `--dry-run` offset reset, and EventBridge archive and replay scoped to specific rules
- How to carry a replay marker (`replayId`) so handlers can suppress external side effects (emails, webhooks) on reprocessed messages
- A six-step replay runbook: stop the bleeding, triage by error reason, sample before full replay, rate-cap the redrive, verify counts, close out
- The numbered series takeaways — five principles distilled from all five Event-Driven Systems articles

**👉 [Poison Messages, DLQs and Safe Replay — Full Article](https://aloknecessary.in/blogs/poison-messages-dlqs-and-safe-replay/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=poison-messages-dlqs-and-safe-replay)**
