---
title: "Instrumenting Agent Traces End-to-End"
published: false
description: Auto-instrumentation gives you pieces of an agent trace, not the trace. Here is how to instrument the agent loop, carry trace context across the MCP boundary, and export to CloudWatch or Azure Monitor.
tags: opentelemetry, ai-agents, mcp, observability
canonical_url: https://aloknecessary.in/blogs/instrumenting-agent-traces-end-to-end/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a single distributed trace stitching together two separate processes — a branching tree of glowing spans on the left crosses a thin luminous bridge to a second tree on the right, with faint broken fragments of a second trace fading away beneath. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

Turn on OpenTelemetry for an agent and the first trace you open looks healthy: model calls, a few HTTP spans, reasonable timings. Then you open the MCP server's trace for the same request and find a different trace ID. Both sides were recorded correctly, in two separate traces, because trace context never crossed the tool-call boundary.

The assumption behind that failure is that auto-instrumentation produces the trace. It produces pieces. It knows about HTTP clients and SDK calls. It doesn't know your agent loop exists, which model call led to which tool call, which attempts were retries, or why a run stopped.

---

## The shape you are aiming for

One trace, with a clear owner for every span:

```text
invoke_agent ticket-triage                  your code
├── chat claude-sonnet                      your code, attempt 1 (failed: 429)
├── chat claude-sonnet                      your code, attempt 2
├── tools/call search_kb        [CLIENT]    MCP SDK
│   └── tools/call search_kb    [SERVER]    MCP SDK, in another process
│       ├── query index                     your server code
│       └── HTTP GET kb-index               auto-instrumentation
└── chat claude-sonnet                      your code
```

## Start the SDK before your code

OpenTelemetry JavaScript SDK 3.x needs Node.js 22.15 or later. Telemetry setup lives in its own file, loaded with `node --import` so libraries are patched before they're imported. Configuration stays in `OTEL_*` environment variables.

One value is a security decision, not a convenience: `OTEL_PROPAGATORS=tracecontext`. `NodeSDK` registers both W3C Trace Context and W3C Baggage by default, and the MCP SDK writes whatever the global propagator produces into `params._meta`. If anything in your process sets baggage, such as a user or tenant ID, every MCP server you call receives it, including third-party ones.

## Instrument the loop

The loop is where the structure lives, and three choices matter:

- Each retry attempt gets its own `chat` span, so a 429 followed by a success shows as two spans while the call-count metric still counts one logical call.
- The run ID is the span ID of the root `invoke_agent` span, which gives every log line and span a shared key.
- The budget limits that stop a runaway run also mark its span as failed, so a `loop_detected` outcome shows up in a trace search, not only in a log query.

## Cross the MCP boundary

This step fixes the two-traces problem. With the MCP TypeScript SDK v2, instrumentation is built in and off by default. Pass `openTelemetry: true` to the client and the server, and the SDK creates the `tools/call` spans on both sides and carries trace context in `params._meta`.

Because the SDK owns the tool span, your loop must not create a second one for MCP tools, or every tool count doubles. With the v1 SDK you do both halves by hand: inject the active context into `_meta` on the client, and extract it as the parent of the server span.

## Get the data out, on both clouds

The agent exports OTLP to a Collector, and the Collector handles cloud authentication. On AWS, traces go to the CloudWatch OTLP traces endpoint (Transaction Search enabled), signed with SigV4 by the Collector. On Azure, Application Insights accepts OTLP natively, generally available since May 2026, and the Collector authenticates with Microsoft Entra.

## When the trace is wrong

A broken trace has a short list of causes: the SDK started after the libraries loaded, the v2 `openTelemetry` option is off, two copies of `@opentelemetry/api` are installed, your own span wraps the SDK's, or the process exits before the batch processor flushes. The full article maps each symptom to its fix.

---

## Read the Full Article

The full post covers:

- The complete agent loop with retry spans, budget enforcement, and the run summary that joins logs to traces
- A span processor that copies the argument fingerprint onto SDK-created MCP spans without breaking sampling
- Hand-written context propagation for the v1 MCP SDK, with the span kinds and names the MCP conventions expect
- The two agent-level histograms for model calls and tool calls per run
- Collector configurations for CloudWatch (SigV4) and Azure Monitor (Entra), plus a troubleshooting table

**👉 [Instrumenting Agent Traces End-to-End — Full Article](https://aloknecessary.in/blogs/instrumenting-agent-traces-end-to-end/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=instrumenting-agent-traces-end-to-end)**
