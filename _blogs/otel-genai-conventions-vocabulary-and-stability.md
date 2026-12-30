---
title: "OTel GenAI Conventions: The Vocabulary and Its Stability"
date: 2026-12-28
last_modified_at: 2026-12-28T11:25:56+05:30
author: Alok Ranjan Daftuar
description: "OpenTelemetry's GenAI semantic conventions give agents a shared vocabulary, but every gen_ai.* name is still at Development stability. This post covers the vocabulary worth learning, the mapping layer that contains churn, and the contract test that catches drift before a dashboard goes blank."
excerpt: "Adopting OpenTelemetry's GenAI conventions does not mean adopting stable names: the first standalone release listed twenty breaking changes. Here is the vocabulary worth learning, and a mapping layer that makes a rename a one-file change."
keywords: "opentelemetry, genai semantic conventions, agent observability, otel genai, semantic conventions stability, gen_ai attributes, otel collector, mcp tracing"
twitter_card: "summary_large_image"
categories: [ai-engineering, devops]
tags: [opentelemetry, ai-agents, observability, semantic-conventions, genai, mcp]
subcategory: agents
series: "Agent Observability"
series_order: 2
---

> A standard is not the same as a stable standard.

The pitch for OpenTelemetry's GenAI conventions is attractive and mostly true: agree on names for model calls, tool executions, and agent runs, and every backend that speaks OTLP can render your agent without a custom integration. The assumption hiding inside that pitch is that the names, once adopted, stay put.

They don't yet. Every `gen_ai.*` span, metric, and attribute is still at Development stability, the lowest rung. The stable attributes you'll see on a GenAI span, such as `error.type`, `server.address`, and `server.port`, come from the core conventions rather than the GenAI group. A Development convention can be renamed or restructured between releases with no deprecation window, and this one has been. The older `gen_ai.system` gave way to `gen_ai.provider.name`, and the token attributes moved from prompt and completion terms to input and output terms. The first standalone release, v0.1.0 on 21 November 2026, lists twenty breaking changes since the last release the conventions shipped in the core repository. Among them, the token-usage histogram was replaced, the workflow span was merged into the agent span, and the provider name stopped being required on in-process agent spans.

So the useful question isn't whether to adopt the conventions, but how to adopt them so that a rename costs an afternoon instead of a dashboard rebuild. This article covers the vocabulary worth learning, how it maps onto the structured logs from [Why Agents Fail Silently (and APM Won't Catch It)](/blogs/why-agents-fail-silently/), and the thin layer of code that contains the churn.

<!-- markdownlint-disable-next-line MD001 -->
### Table of Contents

- [Where the conventions live now](#where-the-conventions-live-now)
- [The vocabulary worth learning](#the-vocabulary-worth-learning)
- [What the standard covers and what it doesn't](#what-the-standard-covers-and-what-it-doesnt)
- [Contain the names in one file](#contain-the-names-in-one-file)
- [A test that catches drift and trespass](#a-test-that-catches-drift-and-trespass)
- [Content capture is opt-in on purpose](#content-capture-is-opt-in-on-purpose)
- [Normalize mixed dialects before they reach a dashboard](#normalize-mixed-dialects-before-they-reach-a-dashboard)
- [Watch upstream so a rename doesn't surprise you](#watch-upstream-so-a-rename-doesnt-surprise-you)
- [What to do this week](#what-to-do-this-week)

## Where the conventions live now

On 12 June 2026, core semantic conventions v1.42.0 deprecated every `gen_ai.*` attribute, metric, event, and span in the core repository and moved them, along with the OpenAI and MCP conventions, to `open-telemetry/semantic-conventions-genai`. The GenAI pages on opentelemetry.io now read "Moved", so a bookmark to the old URLs is a stub.

The new repository cut its first release, v0.1.0, on 21 November 2026. It depends on core semantic conventions v1.45.0 and gives you something earlier months didn't: a tag to pin to. Record the tag you target, and treat a move to a newer one as a change that needs review.

One validation trap comes with the move. In the core registry, the moved attributes appear as Deprecated with the message "Moved to the OpenTelemetry GenAI semantic conventions repository." That means moved, not renamed, so a linter that only knows the core registry will flag current names such as `gen_ai.provider.name`. Validate against the GenAI repository.

## The vocabulary worth learning

One attribute drives the whole model: `gen_ai.operation.name`. It says what kind of work a span represents, and the span name is built from it. For agent-level spans the name is `{operation} {gen_ai.agent.name}` when an agent name is available and just `{operation}` otherwise.

| Operation | What it models | Span name | Attributes you'll actually use |
| --- | --- | --- | --- |
| `chat` | One model call (an inference span, kind `CLIENT`) | `chat {request.model}` | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons` |
| `invoke_agent` | One run of an agent in your process (internal span, kind `INTERNAL`) | `invoke_agent {agent.name}` | `gen_ai.agent.name`, `gen_ai.conversation.id` when you have a real one |
| `invoke_workflow` | Application-defined control flow, such as a graph. Same internal span, different operation name | `invoke_workflow {agent.name}` | `gen_ai.agent.name`, which replaced `gen_ai.workflow.name` |
| `execute_tool` | One tool invocation (kind `INTERNAL`) | `execute_tool {tool.name}` | `gen_ai.tool.name`, `gen_ai.tool.call.id` if the provider supplied one, `gen_ai.tool.type` |
| `plan` | A planning or task-decomposition step, reported only when it can be told apart from ordinary inference | `plan {agent.name}` | `gen_ai.agent.name` |
| `retrieval` | Retrieval done by your framework or application (internal span) | | `gen_ai.data_source.id`, `gen_ai.retrieval.top_k` |

Two things in that table are easy to get wrong. A remote agent service, such as a hosted agent API, gets a separate client span (`gen_ai.client.invoke_agent`); the internal span is for agents running in your own process, which is what most agents built on the raw MCP SDK want. And v0.1.0 deprecated the dedicated retrieval-client span: calls to a search or vector service now follow database or other client conventions, and only retrieval done by your framework or application uses the `retrieval` span.

Every inference span requires two attributes: `gen_ai.operation.name` and `gen_ai.provider.name`. The provider value identifies the telemetry flavor rather than the vendor behind a proxy. Bedrock is `aws.bedrock`, Azure OpenAI is `azure.ai.openai`, Azure AI Inference is `azure.ai.inference`, and direct providers include `anthropic` and `openai`. Capture `gen_ai.response.model` next to the request model, because the model you asked for and the model that served the request aren't always the same.

The agent name has a rule that's easy to violate: `gen_ai.agent.name` must have low cardinality, and the spec advises against framework defaults or type names such as `StateGraph`. When no meaningful name exists, don't record one. A fixed label like `ticket-triage` is what it's for; a per-run identifier is not.

An agent run then becomes an ordinary trace. Here is the looping run from the previous article, rendered the way a trace viewer would show it:

```text
invoke_agent ticket-triage
├── chat claude-sonnet                  finish_reasons=[tool_use]
├── execute_tool search_kb              app.agent.args_hash=9f2c41ab
├── chat claude-sonnet                  finish_reasons=[tool_use]
├── execute_tool search_kb              app.agent.args_hash=9f2c41ab
├── chat claude-sonnet                  finish_reasons=[tool_use]
├── execute_tool search_kb              app.agent.args_hash=9f2c41ab
│   ... 40 more identical pairs ...
└── chat claude-sonnet                  finish_reasons=[stop]
```

The loop that took a custom query over log lines to find is now visible by eye. A sub-agent nests as another `invoke_agent` span, so a multi-agent handoff is a deeper tree rather than a different kind of data. The stateless transport described in [The MCP Stateless Revolution](/blogs/the-mcp-stateless-revolution/) carries W3C trace context in `_meta`, which the MCP conventions now describe as the way a tool call keeps its place in the caller's trace.

## What the standard covers and what it doesn't

Here is the exercise that matters most when adopting: take the fields you already log and see where each one lands. The structured log from the first article maps like this:

| Log field | Home in the conventions | Note |
| --- | --- | --- |
| `run_id` | Trace ID of the `invoke_agent` root span | Keep `app.agent.run_id` as well if old queries must keep working. Do **not** copy it into `gen_ai.conversation.id` |
| `kind: model_call` | A `chat` span | Step order comes from span start time |
| `kind: tool_call`, `tool` | An `execute_tool` span with `gen_ai.tool.name` | |
| `finish_reason` | `gen_ai.response.finish_reasons` | An array, not a string |
| `tokens_in`, `tokens_out` | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` on the `chat` span | Input counts include cached tokens |
| `steps` | `gen_ai.invoke_agent.inference_calls` (histogram metric) | Each logical model call counts once, regardless of retries |
| `tool_calls` | `gen_ai.invoke_agent.tool_calls` (histogram metric) | Counts tool calls the agent itself triggers, failed ones included |
| `total_tokens` | The `gen_ai.client.inference.usage.*` counters | Replaced the older `gen_ai.client.token.usage` histogram in v0.1.0 |
| `duration_ms` | Span duration; `gen_ai.invoke_agent.duration` (metric) | |
| `args_hash` | **No standard attribute** | Custom: `app.agent.args_hash` |
| `result_bytes`, `empty_results` | **No standard attribute** | Custom |
| `outcome` | **No standard attribute** | Custom: `app.agent.outcome`, plus span status |

Roughly half the table lands in the standard, and the half that doesn't is the half that detects failures. The conventions describe what an agent did. They don't encode what your team considers a loop, an empty result, or a budget breach. That belongs under a namespace you own, never in `gen_ai.*`: inventing attributes in someone else's namespace is how a future spec addition collides with your data.

Two rows deserve warnings. The spec says to populate `gen_ai.conversation.id` only from a real conversation or session identifier, and rules out a generated UUID, a trace ID, or a hash of request content as a fallback. A run ID in that field is a convenient lie, because it makes every run look like its own conversation. And the same tokens can appear on several span types, with the v0.1.0 notes stating that `gen_ai.usage.*` span attributes aren't additive across span types. Sum the usage metrics, not the span attributes, or a run's cost will be counted two or three times.

Two of the metrics turn the first article's signals into standard time series. `gen_ai.invoke_agent.tool_calls` and `gen_ai.invoke_agent.inference_calls` record the call counts per agent run, and the relationship between them is informative. Model calls climbing while tool calls stay flat suggests an agent that's deliberating without acting. Tool calls climbing with identical arguments is the retry loop. They're different bugs, and the ratio separates them before the cost alert does.

## Contain the names in one file

The defense against churn is boring and effective: exactly one file in your codebase knows what the attribute strings are. Everything else imports a constant.

```typescript
// otel/genai-attrs.ts — the only file that contains gen_ai.* strings
// Tag of semantic-conventions-genai this code targets (built on core semconv v1.45.0)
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
  // Owned by you. Never place these under gen_ai.*
  runId: "app.agent.run_id",
  argsHash: "app.agent.args_hash",
  outcome: "app.agent.outcome",
} as const;
```

A small span helper then keeps the instrumentation uniform. Two attributes are optional by design: the conversation ID is set only when you have a real one, and the tool call ID only when the model or provider supplied one. The spec also asks for sampling-relevant attributes to be present when the span is created, so the helpers pass them in the span options instead of setting them afterward. Setting `error.type` on failures is worth doing properly, since it's one of the few stable attributes.

```typescript
import { trace, SpanKind, SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api";
import { A } from "./genai-attrs";

const tracer = trace.getTracer("agent-core");

function inSpan<T>(name: string, kind: SpanKind, attributes: Attributes,
                   fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { kind, attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      const e = err as Error;
      span.recordException(e);
      span.setAttribute("error.type", e.name || "Error");
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

// conversationId: pass a real conversation/session ID, or undefined. Never run_id or a trace ID.
export const agentRun = <T>(agent: string, conversationId: string | undefined,
                            fn: (s: Span) => Promise<T>) =>
  inSpan(`invoke_agent ${agent}`, SpanKind.INTERNAL, {
    [A.operation]: "invoke_agent",
    [A.agentName]: agent,
    ...(conversationId ? { [A.conversationId]: conversationId } : {}),
  }, fn);

export const modelCall = <T>(provider: string, model: string, fn: (s: Span) => Promise<T>) =>
  inSpan(`chat ${model}`, SpanKind.CLIENT,
    { [A.operation]: "chat", [A.provider]: provider, [A.requestModel]: model }, fn);

// callId: only when the model or provider supplied one
export const toolCall = <T>(tool: string, argsHash: string, callId: string | undefined,
                            fn: (s: Span) => Promise<T>) =>
  inSpan(`execute_tool ${tool}`, SpanKind.INTERNAL, {
    [A.operation]: "execute_tool",
    [A.toolName]: tool,
    [A.argsHash]: argsHash,
    ...(callId ? { [A.toolCallId]: callId } : {}),
  }, fn);

export function recordUsage(span: Span, r: { model: string; input: number; output: number; finish: string }) {
  span.setAttributes({
    [A.responseModel]: r.model,
    [A.inputTokens]: r.input,
    [A.outputTokens]: r.output,
    [A.finishReasons]: [r.finish],
  });
}
```

The span kinds follow the current spec: `CLIENT` for a model call, `INTERNAL` for an in-process agent run and for tool execution.

## A test that catches drift and trespass

Containing the names helps only if something fails when they're wrong. A small contract test runs the instrumented code against an in-memory exporter and asserts three things: every span carries what it should, nothing under `gen_ai.*` was invented outside the allowlist, and no span borrowed its trace ID as a conversation ID.

The example targets OpenTelemetry JS SDK 3.x, which needs Node.js 22.15 or later and replaced the old tracing packages with `@opentelemetry/sdk-trace`. In 3.x, `register()` is gone, so the test sets the tracer provider and context manager itself, and span processors take an options object:

```typescript
import { test } from "node:test";
import assert from "node:assert/strict";
import { trace, context } from "@opentelemetry/api";
import { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter }
  from "@opentelemetry/sdk-trace";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { A } from "./genai-attrs";
import { runAgentFixture } from "./fixtures";   // runs one agent turn with fake deps

test("spans stay inside the declared vocabulary", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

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
    // The spec forbids trace IDs as a conversation-ID fallback
    assert.notEqual(span.attributes[A.conversationId], span.spanContext().traceId);
  }

  const tools = spans.filter((s) => s.attributes[A.operation] === "execute_tool");
  assert.ok(tools.length > 0);
  for (const t of tools) assert.ok(t.attributes[A.toolName], "tool span missing tool name");
});
```

On SDK 2.x the imports come from `@opentelemetry/sdk-trace-base`, the provider is `BasicTracerProvider`, and `SimpleSpanProcessor` takes the exporter positionally. On 3.x, `TracerProvider`, `SimpleSpanProcessor`, and `InMemorySpanExporter` all come from `@opentelemetry/sdk-trace`, as the MCP TypeScript SDK's own OpenTelemetry docs show.

When a library upgrade starts producing a renamed attribute, this test fails in CI and points at the one file to change, instead of a dashboard going quietly blank in production.

The test only helps if upgrades arrive in a form it can judge, so group every OpenTelemetry package into a single pull request. That matters more than it used to: SDK 2.x packages require `@opentelemetry/api` below 1.10 and SDK 3.x packages require 1.10, so upgrading one package at a time produces peer-dependency errors or two copies of the API.

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    groups:
      otel-genai:
        patterns:
          - "@opentelemetry/*"
    open-pull-requests-limit: 5
```

## Content capture is opt-in on purpose

Prompts, completions, and tool payloads are the most sensitive things an agent produces, and v0.1.0 treats them that way: by default nothing is recorded. The standardized setting is `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`, which defaults to `NO_CONTENT`; `SPAN_ONLY`, `EVENT_ONLY`, and `SPAN_AND_EVENT` opt in, and uploads to external storage are configured separately. Libraries adopt this at their own pace and some still document a differently named variable, so check the one you run.

With capture on, the opt-in attributes are `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`, and, on tool spans, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. The spec warns they're likely to contain personal data, and that tool arguments and results are unbounded in size. That's why the previous article logged a hash instead: `app.agent.args_hash` gives you repeat detection without carrying the payload.

For content you do want to keep, v0.1.0 adds a middle path. `_ref` variants such as `gen_ai.input.messages_ref` carry a URI to content stored elsewhere, for example an object in S3 or Azure Blob Storage with its own access control. Don't embed credentials in that URI, such as signed-URL query parameters, and remember the URI itself can reveal bucket or tenant names.

The stance worth taking is to capture content in staging, where you're debugging prompt quality, and restrict production to metadata: model, operation, duration, token counts, and error type. That covers cost, latency, and most error triage, and content becomes something you fetch for one specific trace once metadata has told you where to look.

## Normalize mixed dialects before they reach a dashboard

Instrumentation libraries won't all move at once, so a real system emits several dialects. Many libraries still default to an older convention version and switch to the current one only when you set `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental`. The spec's own transition guidance for that variable was removed in v0.1.0, so each library's documentation is now the authority on what it emits by default.

The result is one service writing `gen_ai.system`, another writing `gen_ai.provider.name`, and dashboards that must treat them as one field. A schema file that lets a backend migrate old names at ingest would be the clean fix, but it needs a published schema URL for the GenAI repository and a backend that honors it. Until then, a Collector `transform` processor is the practical stand-in. These renames are documented ones, including `cache_creation` to `cache_write` from v0.1.0:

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
          - set(attributes["gen_ai.usage.cache_write.input_tokens"], attributes["gen_ai.usage.cache_creation.input_tokens"])
              where attributes["gen_ai.usage.cache_creation.input_tokens"] != nil and attributes["gen_ai.usage.cache_write.input_tokens"] == nil
          - delete_key(attributes, "gen_ai.usage.cache_creation.input_tokens")
```

Each rename you discover becomes two lines here instead of a migration across every consumer. Record next to the list which library versions produce which dialect, so you can remove a rule when the last producer upgrades.

## Watch upstream so a rename doesn't surprise you

The contract test catches drift after a library upgrade. It can't warn you that the specification itself has moved. The repository's changelog is assembled at release time, so the reliable signal is a new release. A weekly job can compare the latest tag with the one you target and open an issue listing release-note lines that mention an attribute you emit:

```yaml
name: genai-semconv-watch
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:
permissions:
  contents: read
  issues: write
jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Compare the latest upstream release with the tag we target
        env:
          GH_TOKEN: ${{ github.token }}
          UPSTREAM: open-telemetry/semantic-conventions-genai
        run: |
          PINNED=$(sed -nE 's/.*SEMCONV_TARGET = "(v[0-9.]+)".*/\1/p' otel/genai-attrs.ts)
          LATEST=$(gh release view --repo "$UPSTREAM" --json tagName -q .tagName)
          [ "$PINNED" = "$LATEST" ] && exit 0

          TITLE="GenAI semconv $LATEST released (we target $PINNED)"
          EXISTING=$(gh issue list --state open --search "in:title \"$TITLE\"" --json number -q length)
          [ "$EXISTING" -gt 0 ] && exit 0

          gh release view "$LATEST" --repo "$UPSTREAM" --json body -q .body > notes.md
          grep -oE '"gen_ai\.[a-z_.]+"' otel/genai-attrs.ts | tr -d '"' | sort -u > ours.txt
          {
            echo "Upstream is at $LATEST; this repo targets $PINNED."
            echo
            echo "Release-note lines that mention attributes we emit:"
            grep -F -f ours.txt notes.md || echo "(none found; read the notes anyway)"
          } > body.md
          gh issue create --title "$TITLE" --body-file body.md
```

It's deliberately crude: a text match will miss a rename described in different words and will occasionally flag a line that isn't breaking. The value is cheap early warning, enough to stop a rename from being discovered by a blank dashboard, and it costs nothing when upstream is quiet.

## What to do this week

Pin to the v0.1.0 tag and record it in the mapping file. Add the helpers, instrument one agent, run the contract test in CI, and send metadata only in production. Everything else about the conventions is detail you can absorb as you need it.

> 📌 **Key Takeaway:** OpenTelemetry's GenAI conventions give agents a shared vocabulary, but every `gen_ai.*` name is still in Development and the first release changed twenty things. Adopt them behind one file that owns the strings, put your own failure signals under your own namespace, never invent a conversation ID, and let a contract test tell you when a library upgrade changes the names underneath you.
