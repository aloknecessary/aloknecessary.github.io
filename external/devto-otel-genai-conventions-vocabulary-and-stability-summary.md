---
title: "OTel GenAI Conventions: The Vocabulary and Its Stability"
published: false
description: OpenTelemetry's GenAI semantic conventions give agents a shared vocabulary, but every gen_ai.* name is still at Development stability — the first standalone release listed twenty breaking changes.
tags: opentelemetry, observability, ai-agents, devops
canonical_url: https://aloknecessary.in/blogs/otel-genai-conventions-vocabulary-and-stability/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a distributed tracing pipeline for AI agents — glowing span trees branching across a dark canvas, each node labeled with faint attribute names, connected by luminous trace lines that pulse with data flow. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

OpenTelemetry's GenAI conventions are the right bet for agent observability: agree on names for model calls, tool executions, and agent runs, and every OTLP-speaking backend can render your agent without a custom integration. The catch is that every `gen_ai.*` span, metric, and attribute is still at Development stability — the lowest rung. The first standalone release, v0.1.0 on 21 November 2026, listed twenty breaking changes. The older `gen_ai.system` became `gen_ai.provider.name`, token attributes moved from prompt/completion to input/output terms, the token-usage histogram was replaced, and the workflow span was merged into the agent span.

The useful question isn't whether to adopt the conventions — it's how to adopt them so a rename costs an afternoon instead of a dashboard rebuild.

---

## Where the conventions live now

On 12 June 2026, core semantic conventions v1.42.0 deprecated every `gen_ai.*` attribute and moved them to a dedicated repository: `open-telemetry/semantic-conventions-genai`. The GenAI pages on opentelemetry.io now read "Moved". The new repository cut its first release, v0.1.0, on 21 November 2026, built on core semconv v1.45.0 — giving you a tag to pin to for the first time.

One validation trap: in the core registry, moved attributes appear as Deprecated with the message "Moved to the OpenTelemetry GenAI semantic conventions repository." A linter that only knows the core registry will flag current names like `gen_ai.provider.name`. Validate against the GenAI repository.

## The vocabulary worth learning

One attribute drives the whole model: `gen_ai.operation.name`. It says what kind of work a span represents, and the span name is built from it.

| Operation | What it models | Key attributes |
| --- | --- | --- |
| `chat` | One model call (`CLIENT` span) | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons` |
| `invoke_agent` | In-process agent run (`INTERNAL`) | `gen_ai.agent.name`, `gen_ai.conversation.id` |
| `execute_tool` | One tool invocation (`INTERNAL`) | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type` |
| `invoke_workflow` | Application-defined control flow | `gen_ai.agent.name` |
| `retrieval` | Retrieval done by your framework | `gen_ai.data_source.id`, `gen_ai.retrieval.top_k` |

Every inference span requires two attributes: `gen_ai.operation.name` and `gen_ai.provider.name`. The provider value identifies the telemetry flavor — `aws.bedrock`, `azure.ai.openai`, `anthropic`, `openai`. Always capture `gen_ai.response.model` alongside the request model; the model you asked for and the one that served the request aren't always the same.

`gen_ai.agent.name` must have low cardinality. The spec advises against framework defaults or type names like `StateGraph`. A fixed label like `ticket-triage` is what it's for; a per-run identifier is not.

## Contain the names in one file

The defense against churn is boring and effective: exactly one file in your codebase knows what the attribute strings are. Everything else imports a constant.

```typescript
// otel/genai-attrs.ts — the only file that contains gen_ai.* strings
export const SEMCONV_TARGET = "v0.1.0";

export const A = {
  operation: "gen_ai.operation.name",
  provider: "gen_ai.provider.name",
  requestModel: "gen_ai.request.model",
  responseModel: "gen_ai.response.model",
  inputTokens: "gen_ai.usage.input_tokens",
  outputTokens: "gen_ai.usage.output_tokens",
  finishReasons: "gen_ai.response.finish_reasons",
  agentName: "gen_ai.agent.name",
  conversationId: "gen_ai.conversation.id",
  toolName: "gen_ai.tool.name",
  toolCallId: "gen_ai.tool.call.id",
  // Owned by you — never place these under gen_ai.*
  runId: "app.agent.run_id",
  argsHash: "app.agent.args_hash",
  outcome: "app.agent.outcome",
} as const;
```

A rename in the spec becomes a one-line change in this file. Nothing else in the codebase needs to know.

## What the standard covers and what it doesn't

Roughly half of a typical agent's log fields land in the standard. The half that doesn't is the half that detects failures — loops, empty results, budget breaches. Those belong under a namespace you own, never in `gen_ai.*`. Inventing attributes in someone else's namespace is how a future spec addition collides with your data.

Two rows deserve specific warnings:

- **`gen_ai.conversation.id`** — the spec rules out a generated UUID, a trace ID, or a hash of request content as a fallback. A run ID in that field makes every run look like its own conversation.
- **Token counting** — `gen_ai.usage.*` span attributes aren't additive across span types. Sum the usage metrics, not the span attributes, or a run's cost will be counted two or three times.

## A contract test that catches drift

Containing the names helps only if something fails when they're wrong. A small contract test runs the instrumented code against an in-memory exporter and asserts three things: every span carries what it should, nothing under `gen_ai.*` was invented outside the allowlist, and no span borrowed its trace ID as a conversation ID.

```typescript
test("spans stay inside the declared vocabulary", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);

  await runAgentFixture();
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();

  const allowed = new Set<string>(Object.values(A));
  for (const span of spans) {
    for (const key of Object.keys(span.attributes)) {
      if (key.startsWith("gen_ai.")) {
        assert.ok(allowed.has(key), `unexpected gen_ai attribute: ${key}`);
      }
    }
    assert.notEqual(span.attributes[A.conversationId], span.spanContext().traceId);
  }
});
```

When a library upgrade starts producing a renamed attribute, this test fails in CI and points at the one file to change — instead of a dashboard going quietly blank in production.

## Normalize mixed dialects at the Collector

Instrumentation libraries won't all move at once. Many still default to an older convention version. The result is one service writing `gen_ai.system`, another writing `gen_ai.provider.name`. A Collector `transform` processor is the practical stand-in until a published schema URL exists:

```yaml
processors:
  transform/genai-normalize:
    trace_statements:
      - context: span
        statements:
          - set(attributes["gen_ai.provider.name"], attributes["gen_ai.system"])
              where attributes["gen_ai.system"] != nil and attributes["gen_ai.provider.name"] == nil
          - delete_key(attributes, "gen_ai.system")
          - set(attributes["gen_ai.usage.input_tokens"], attributes["gen_ai.usage.prompt_tokens"])
              where attributes["gen_ai.usage.prompt_tokens"] != nil and attributes["gen_ai.usage.input_tokens"] == nil
          - delete_key(attributes, "gen_ai.usage.prompt_tokens")
```

Each rename you discover becomes two lines here instead of a migration across every consumer.

---

## Read the Full Article

The full post covers:

- The complete operation vocabulary table with span kinds, span name patterns, and every attribute you'll actually use
- The full span helper implementation (`agentRun`, `modelCall`, `toolCall`, `recordUsage`) with correct `CLIENT`/`INTERNAL` span kinds and sampling-safe attribute placement
- Content capture opt-in (`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`), the `_ref` URI variants for external storage, and the production vs staging stance
- A GitHub Actions weekly watcher that compares your pinned semconv tag against the latest upstream release and opens an issue listing release-note lines that mention attributes you emit
- The full Dependabot config that groups all `@opentelemetry/*` packages into one PR — critical because SDK 2.x and 3.x have incompatible `@opentelemetry/api` peer requirements

**👉 [OTel GenAI Conventions: The Vocabulary and Its Stability — Full Article](https://aloknecessary.in/blogs/otel-genai-conventions-vocabulary-and-stability/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=otel-genai-conventions-vocabulary-and-stability)**
