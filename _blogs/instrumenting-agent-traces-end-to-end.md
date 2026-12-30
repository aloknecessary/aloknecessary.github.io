---
title: "Instrumenting Agent Traces End-to-End"
date: 2026-12-30
last_modified_at: 2026-12-30T12:13:35+05:30
author: Alok Ranjan Daftuar
description: "Auto-instrumentation gives you pieces of an agent trace, not the trace. This post instruments an agent loop, carries trace context across the MCP boundary without leaking baggage, and exports to CloudWatch or Azure Monitor through an OpenTelemetry Collector."
excerpt: "Auto-instrumentation gives you pieces of a trace, not the trace. Here is how to instrument an agent loop, carry context across the MCP boundary, and land the result in CloudWatch or Azure Monitor without losing the thread."
keywords: "agent tracing, opentelemetry, mcp tracing, trace context propagation, otel collector, cloudwatch, azure monitor, ai agents, distributed tracing, genai semantic conventions"
twitter_card: "summary_large_image"
categories:
  - ai-engineering
  - devops
tags: [opentelemetry, ai-agents, mcp, distributed-tracing, observability, typescript, aws, azure]
subcategory: agents
series: "Agent Observability"
series_order: 3
---

## The first trace is usually two traces

Turn on OpenTelemetry for an agent and the first trace you open looks healthy: model calls, a few HTTP spans, reasonable timings. Then you open the MCP server's trace for the same request and find a different trace ID. The agent's spans and the tool server's spans were recorded perfectly, in two separate traces, because trace context never crossed the tool-call boundary.

That failure is the rule rather than the exception, and it comes from an assumption worth naming: that auto-instrumentation produces the trace. It produces pieces. It knows about HTTP clients and SDK calls. It doesn't know your agent loop exists, which model call led to which tool call, which attempts were retries, or why a run stopped. The previous articles gave you the pieces for the rest of it: [the log schema that detects failures](/blogs/why-agents-fail-silently/) and [the attribute vocabulary and mapping layer](/blogs/otel-genai-conventions-vocabulary-and-stability/). This article assembles them into one trace that crosses process boundaries.

The target shape looks like this, with who creates each span noted on the right:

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

<!--more-->

<!-- markdownlint-disable-next-line MD001 -->
### Table of Contents

- [The first trace is usually two traces](#the-first-trace-is-usually-two-traces)
- [Start the SDK before your code](#start-the-sdk-before-your-code)
- [Instrument the loop](#instrument-the-loop)
- [Cross the MCP boundary](#cross-the-mcp-boundary)
- [Count calls per run](#count-calls-per-run)
- [Get the data out, on both clouds](#get-the-data-out-on-both-clouds)
- [When the trace is wrong](#when-the-trace-is-wrong)

---

## Start the SDK before your code

The OpenTelemetry JavaScript SDK 3.x needs Node.js 22.15 or later, which a current `node:22` image, like the one in [Deploying MCP Servers on Kubernetes](/blogs/deploying-mcp-servers-on-kubernetes/), satisfies. Telemetry setup lives in its own file that's loaded before anything else, so libraries are patched before they're imported:

```typescript
// src/otel.ts — start with: node --import ./dist/otel.js dist/main.js
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { ArgsHashProcessor } from "./otel/args-hash-processor";

// Endpoint, service name, resource attributes and propagators come from OTEL_* variables
const sdk = new NodeSDK({
  spanProcessors: [
    new ArgsHashProcessor(),
    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
  ],
  metricReaders: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
  instrumentations: [
    getNodeAutoInstrumentations({ "@opentelemetry/instrumentation-fs": { enabled: false } }),
  ],
});
sdk.start();

// Call after in-flight work has drained, so the last spans aren't lost on a pod restart
export const flushTelemetry = () => sdk.shutdown();
```

Configuration stays in the environment, where the Deployment can set it per cluster. One value here is a security decision rather than a convenience:

```yaml
env:
  - name: OTEL_SERVICE_NAME
    value: ticket-agent
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://otel-collector.observability:4318
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: deployment.environment.name=prod,service.version=1.4.0
  - name: OTEL_PROPAGATORS
    value: tracecontext          # not the default: see below
```

`NodeSDK` registers both W3C Trace Context and W3C Baggage by default, and the MCP SDK writes whatever the global propagator produces into `params._meta`. If anything in your process sets baggage, such as a user ID or tenant, every MCP server you call receives it, including third-party ones. Setting `OTEL_PROPAGATORS=tracecontext` sends the trace link and nothing else.

## Instrument the loop

The agent loop from the first article is where the structure lives. It now uses the span helpers from the second one, with three changes worth noticing.

Each retry attempt gets its own `chat` span, so a 429 followed by a success shows as two spans, while the call-count metric still counts one logical call. The run ID becomes the span ID of the root `invoke_agent` span, which gives every log line and span a shared key without a second identifier to carry around. And the same budget limits that stop a runaway run now mark its span as failed, so a `loop_detected` outcome is visible in a trace search rather than only in a log query.

```typescript
import { context, SpanStatusCode } from "@opentelemetry/api";
import { agentRun, modelCall, toolCall, recordUsage } from "./otel/genai-spans";
import { ARGS_HASH } from "./otel/args-hash-processor";
import { argsHash, emit } from "./log";            // canonical hash + stdout logger from article 1
import { recordAgentMetrics } from "./otel/agent-metrics";

export async function runAgent(task: string, deps: Deps, budget: Budget, conversationId?: string) {
  return agentRun("ticket-triage", conversationId, async (root) => {
    const { traceId, spanId: runId } = root.spanContext();
    const messages: Message[] = [{ role: "user", content: task }];
    const seen = new Map<string, number>();
    const started = Date.now();
    let step = 0, modelTurns = 0, tokens = 0, toolCalls = 0, toolErrors = 0, emptyResults = 0;
    let outcome: "completed" | "budget_exceeded" | "loop_detected" = "completed";

    while (true) {
      if (++step > budget.maxSteps) { outcome = "budget_exceeded"; break; }

      // One span per attempt; modelTurns counts the logical call once
      const turn = await withRetries(3, (attempt) =>
        modelCall(deps.provider, deps.model, async (span) => {
          span.setAttribute("app.retry.attempt", attempt);
          const r = await deps.callModel(messages);
          recordUsage(span, { model: r.model, input: r.tokensIn, output: r.tokensOut, finish: r.finishReason });
          return r;
        }));
      modelTurns++;
      tokens += turn.tokensIn + turn.tokensOut;
      if (tokens > budget.maxTokens) { outcome = "budget_exceeded"; break; }
      if (!turn.toolCall) break;

      const { name, args, id } = turn.toolCall;
      const hash = argsHash(args);
      const count = (seen.get(`${name}:${hash}`) ?? 0) + 1;
      seen.set(`${name}:${hash}`, count);
      if (count > budget.maxRepeats) { outcome = "loop_detected"; break; }

      toolCalls++;
      try {
        // MCP tools get their span from the MCP SDK; local tools get ours. Never both.
        const call = deps.isMcpTool(name)
          ? () => deps.callTool(name, args)
          : () => toolCall(name, hash, id, () => deps.callTool(name, args));
        const result = await context.with(context.active().setValue(ARGS_HASH, hash), call);
        if (isEmpty(result)) emptyResults++;
        messages.push({ role: "tool", content: result });
      } catch (err) {
        toolErrors++;
        messages.push({ role: "tool", content: { error: String(err) } });
      }
    }

    root.setAttribute("app.agent.outcome", outcome);
    if (outcome !== "completed") {
      root.setAttribute("error.type", outcome);
      root.setStatus({ code: SpanStatusCode.ERROR });
    }
    recordAgentMetrics("ticket-triage", modelTurns, toolCalls);
    // The same run summary as before, now joinable to the trace
    emit({
      kind: "run_summary", run_id: runId, trace_id: traceId, ts: new Date().toISOString(),
      outcome, steps: step, tool_calls: toolCalls, tool_errors: toolErrors,
      empty_results: emptyResults, total_tokens: tokens, duration_ms: Date.now() - started,
    });
  });
}
```

`Deps` gains `provider`, `model`, and `isMcpTool(name)`, `withRetries` is whatever retry helper you already use as long as it passes the attempt number, and `RunSummary` from the first article gains a `trace_id` field. The per-step log lines can go, since spans now carry the same information with structure. The run summary stays, because it keeps the existing queries working and the added `trace_id` turns any alert on it into a link to the trace. If one upstream request can trigger several agent runs inside a single trace, the span ID is the better run key, which is why it's used here rather than the trace ID.

## Cross the MCP boundary

This is the step that fixes the two-traces problem. What you do depends on the SDK generation.

**With the TypeScript SDK v2**, the instrumentation is built in and off by default. Pass `openTelemetry: true` to the client and to the server, and the SDK creates the `tools/call {tool}` spans on both sides and carries trace context in `params._meta`:

```typescript
// Agent process
import { Client } from "@modelcontextprotocol/client";
const client = new Client({ name: "ticket-agent", version: "1.4.0" }, { openTelemetry: true });

// MCP server process (its own otel.ts, its own OTEL_SERVICE_NAME)
import { McpServer } from "@modelcontextprotocol/server";
import { trace } from "@opentelemetry/api";
import * as z from "zod/v4";

const server = new McpServer({ name: "kb", version: "1.0.0" }, { openTelemetry: true });

server.registerTool("search_kb", { inputSchema: z.object({ query: z.string() }) }, async ({ query }) => {
  const hits = await index.search(query);
  // The active span here is the SDK's server span: enrich it, don't replace it
  trace.getActiveSpan()?.setAttribute("app.kb.result_count", hits.length);
  return { content: [{ type: "text", text: JSON.stringify(hits) }] };
});
```

Because the SDK owns the tool span, the agent loop above deliberately doesn't create an `execute_tool` span for MCP tools. Two spans for one call would double every count of tool executions. The one thing you can't do from outside is add your own attributes to the SDK's span, and that's what the processor in `otel.ts` is for. It copies the argument fingerprint from the active context onto any span named `tools/call …` at the moment it starts:

```typescript
// src/otel/args-hash-processor.ts
import { createContextKey, type Context } from "@opentelemetry/api";
import type { Span, ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace";
import { A } from "./genai-attrs";

export const ARGS_HASH = createContextKey("app.agent.args_hash");

export class ArgsHashProcessor implements SpanProcessor {
  onStart(span: Span, parent: Context): void {
    const hash = parent.getValue(ARGS_HASH);
    if (typeof hash === "string" && span.name.startsWith("tools/call")) {
      span.setAttribute(A.argsHash, hash);
    }
  }
  onEnd(_span: ReadableSpan): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}
```

Processors run after the sampler has already decided, so this only works for attributes that aren't sampling inputs. The fingerprint isn't; the agent name and operation name are, which is why the previous article passes them when the span is created.

**With the v1 SDK**, nothing is built in, and you do both halves by hand with the same wire format. The client injects the active context into `_meta`, and the server extracts it as the parent of its own span. `inSpan` here is the helper from the second article, with `export` added:

```typescript
// Agent side
async function callToolTraced(client: Client, name: string, args: Record<string, unknown>) {
  return inSpan(`tools/call ${name}`, SpanKind.CLIENT, {
    [A.mcpMethod]: "tools/call", [A.operation]: "execute_tool", [A.toolName]: name,
  }, async () => {
    const meta: Record<string, string> = {};
    propagation.inject(context.active(), meta);          // traceparent, tracestate
    return client.callTool({ name, arguments: args, _meta: meta });
  });
}

// Server side
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const parent = propagation.extract(context.active(), request.params._meta ?? {});
  return context.with(parent, () =>
    inSpan(`tools/call ${request.params.name}`, SpanKind.SERVER, {
      [A.mcpMethod]: "tools/call", [A.operation]: "execute_tool", [A.toolName]: request.params.name,
    }, () => handleTool(request)));
});
```

Add `mcpMethod: "mcp.method.name"` to the attribute map from the second article. The names follow the MCP conventions: `{method} {target}` for the span name, `CLIENT` and `SERVER` kinds, and `gen_ai.operation.name=execute_tool` so an MCP tool call still reads as a tool call to anything that counts them. The v2 SDK's documentation marks its instrumentation experimental and warns that span and attribute names can change in a minor release, which is the same churn the mapping layer exists to absorb.

## Count calls per run

Spans answer "what happened in this run." The agent-level metrics answer "how do runs differ from each other across the fleet." Two histograms from the conventions record how many model calls and tool calls each invocation made, recorded once when the run ends:

```typescript
// src/otel/agent-metrics.ts
import { metrics } from "@opentelemetry/api";
import { A } from "./genai-attrs";

const meter = metrics.getMeter("agent-core");

const toolCallsPerRun = meter.createHistogram("gen_ai.invoke_agent.tool_calls", {
  unit: "{tool_call}",
  description: "Tool calls an agent makes during one invocation",
  advice: { explicitBucketBoundaries: [1, 2, 4, 8, 16, 32, 64, 128] },
});
const inferenceCallsPerRun = meter.createHistogram("gen_ai.invoke_agent.inference_calls", {
  unit: "{inference_call}",
  description: "Model calls an agent makes during one invocation",
});

export function recordAgentMetrics(agent: string, modelTurns: number, toolCalls: number) {
  const attributes = { [A.agentName]: agent };
  inferenceCallsPerRun.record(modelTurns, attributes);
  toolCallsPerRun.record(toolCalls, attributes);
}
```

Token usage is a separate case. The token metrics were redefined in the first standalone release of the conventions, so this code leaves them to the model client's own instrumentation and keeps token counts on the spans, where they're already recorded. If you emit token metrics by hand, take the instrument names and required attributes from the inference token metrics page of the release tag you pin.

## Get the data out, on both clouds

The agent exports OTLP over HTTP to a Collector in the cluster, as the `OTEL_EXPORTER_OTLP_ENDPOINT` above says. The cloud-specific part is how the Collector authenticates to the backend, and it's small. This is the minimum that gets traces landing; decisions about sampling, redaction, and routing sit on top of it.

On AWS, traces go to the CloudWatch OTLP traces endpoint, which requires Transaction Search to be enabled in the Region. The SDK's own exporter doesn't sign requests with SigV4, so CloudWatch rejects direct calls from it, and the Collector does the signing. (CloudWatch also supports API-key authentication for direct sends, but support varies by Region.) Grant the Collector's IRSA role `AWSXrayWriteOnlyPolicy` or `CloudWatchAgentServerPolicy`:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch: {}
extensions:
  sigv4auth:
    region: ${env:AWS_REGION}
    service: xray                 # always "xray" for traces
exporters:
  otlphttp/cloudwatch:
    traces_endpoint: https://xray.${env:AWS_REGION}.amazonaws.com/v1/traces
    compression: gzip
    auth:
      authenticator: sigv4auth
service:
  extensions: [sigv4auth]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/cloudwatch]
```

On Azure, Application Insights accepts OTLP natively, generally available since May 2026. Create the Application Insights resource with OTLP support turned on, which provisions the data collection endpoint and rule, then copy the endpoint URLs from the resource's OTLP Connection Info. The Collector authenticates with Microsoft Entra through the Azure Authentication extension:

```yaml
extensions:
  azureauth:
    scopes:
      - https://monitor.azure.com/.default
    # identity settings (managed or workload identity): see the Azure Monitor Collector guide
exporters:
  otlphttp/azuremonitor:
    traces_endpoint: "https://<traces endpoint from OTLP Connection Info>"
    auth:
      authenticator: azureauth
service:
  extensions: [azureauth]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/azuremonitor]
```

Metrics follow the same pattern against each cloud's metrics endpoint, which has its own authentication settings, so use the CloudWatch OpenTelemetry quickstart and the Azure Monitor OTLP guide for those lines. A word on component names: the Collector has been renaming exporters, with `otlp_http` and `azure_monitor` appearing in newer docs, so use the spelling your Collector version documents. If you'd rather skip the Collector on Azure, the Azure Monitor OpenTelemetry distro for Node is the direct route, but it brings its own OpenTelemetry package versions, and all OpenTelemetry packages in one service have to come from the same SDK generation.

## When the trace is wrong

A broken trace has a short list of causes, and they show up as specific symptoms:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Agent and MCP server spans sit in two traces | No context manager, so the client span has no active context to inject; or the SDK started after the libraries loaded | Start with `--import ./dist/otel.js`; `NodeSDK` registers the async-local-storage context manager, hand-built providers must |
| No `traceparent` in `_meta` | v2 `openTelemetry` option not set (it's off by default); or `@opentelemetry/api` older than 1.9; or two copies of the API installed | Set the option; run `npm ls @opentelemetry/api` and make sure one 1.10.x copy shows |
| Tool calls counted twice | Your own span wrapped around the SDK's, or a second MCP integration (an error-tracking SDK, say) is also tracing | One span per tool call; leave `openTelemetry` off for any instance another tool already traces |
| Tenant or user data appears on a third-party MCP server | Baggage is in the default propagator and `_meta` carries it | `OTEL_PROPAGATORS=tracecontext` |
| Traces never reach CloudWatch | Transaction Search isn't enabled in the Region, or the Collector's role lacks the X-Ray write policy | Enable it; attach `AWSXrayWriteOnlyPolicy` or `CloudWatchAgentServerPolicy` |
| The last spans of a run vanish on rollout | The process exits before the batch processor flushes | Drain in-flight runs, then `await flushTelemetry()` in the SIGTERM handler |

---

> **📌 Key Takeaway**
>
> A trace of an agent is complete only when context crosses every boundary: model call to loop, loop to MCP client, client to server over `params._meta`. Instrument the loop yourself, let the MCP SDK own the tool spans, send trace context without baggage, and treat a trace that splits in two as a configuration bug with a short list of causes.
