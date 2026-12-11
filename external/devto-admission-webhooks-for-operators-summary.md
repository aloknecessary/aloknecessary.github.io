---
title: "Admission Webhooks: Validating, Mutating, and the Failure Policy That Can Take Your Cluster Down"
published: false
description: Every admission webhook is a synchronous dependency in the API server's write path — here is how to build, scope, and deploy one without wedging your cluster.
tags: kubernetes, devops, kubebuilder, cloudnative
canonical_url: https://aloknecessary.in/blogs/admission-webhooks-for-operators/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a Kubernetes API server admission pipeline. A stream of resource requests flows through a series of glowing gate nodes — mutating, then validating — before reaching a locked etcd vault. One gate pulses red, suggesting a failure policy decision point. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

Webhooks have a reputation as the proper place for validation in a Kubernetes operator. For an operator they're closer to the last resort. Every admission webhook is a network call made synchronously inside the API server's write path, to a Pod you operate, over TLS you have to keep valid. The most consequential line in the whole operator is often a single field — `failurePolicy` — because it decides whether your webhook's bad day becomes your cluster's.

This article covers what genuinely needs a webhook (and what doesn't), how to build both validating and mutating webhooks with Kubebuilder, and how to scope and deploy them so they can't wedge the system they protect.

---

## When a webhook is actually needed

The decision tree matters because every webhook you don't build is one fewer synchronous dependency in the write path:

| Need | Where it lives |
| --- | --- |
| Range, enum, regex, immutability, cross-field rule on one object | CRD schema and CEL (`x-kubernetes-validations`) |
| A static default value | `default:` in the CRD schema |
| A default that depends on another field | Mutating webhook |
| Validation that must look at other objects | Validating webhook (CEL can't list objects) |
| Validation that calls an external system | Validating webhook, with great caution |
| Policy over resources you don't own | ValidatingAdmissionPolicy first |

## Where in the request webhooks run

```text
kubectl apply ─► authn / authz
              ─► mutating webhooks        (serial; may be reinvoked)
              ─► schema validation        (OpenAPI + CEL)
              ─► validating webhooks      (parallel)
              ─► persisted to etcd
```

Mutation comes before schema validation — a defaulting webhook can fix an object the schema would otherwise reject. It also means mutating handlers must be idempotent, since the API server may call them again after another webhook changes the object.

## Building both with Kubebuilder

```bash
kubebuilder create webhook --group platform --version v1alpha1 \
  --kind TenantEnvironment --defaulting --programmatic-validation
```

The defaulter fills a tier-dependent field that a literal CRD default can't express:

```go
var tierDefaults = map[string]int32{"sandbox": 20, "standard": 50, "restricted": 100}

func (d *TenantEnvironmentDefaulter) Default(_ context.Context, obj runtime.Object) error {
    t, ok := obj.(*TenantEnvironment)
    if !ok {
        return fmt.Errorf("expected a TenantEnvironment, got %T", obj)
    }
    if t.Spec.MaxPods == 0 {
        t.Spec.MaxPods = tierDefaults[t.Spec.Tier]
    }
    return nil
}
```

The validator enforces a cross-object budget — the case CEL can't handle:

```go
func (v *TenantEnvironmentValidator) ValidateUpdate(ctx context.Context, _, newObj runtime.Object) (admission.Warnings, error) {
    t := newObj.(*TenantEnvironment)
    if !t.DeletionTimestamp.IsZero() {
        return nil, nil // never block the controller removing its own finalizer
    }
    return v.checkBudget(ctx, t)
}
```

Two details here are deliberate. The deletion early return prevents a deleting tenant from getting stuck in `Terminating` forever — the controller removes its finalizer with an UPDATE that passes through this webhook. And a plain error returned from a handler is a *response* that denies the request; `failurePolicy` only governs the case where the API server can't get an answer at all.

## Failure policy and blast radius

```yaml
webhooks:
  - name: vtenantenvironment.platform.example.org
    failurePolicy: Fail          # protects a budget invariant
    timeoutSeconds: 5
    rules:
      - apiGroups: [platform.example.org]
        operations: [CREATE, UPDATE]
        resources: [tenantenvironments]   # NOT tenantenvironments/status
    matchConditions:
      - name: exclude-controller
        expression: "request.userInfo.username != 'system:serviceaccount:tenant-operator-system:tenant-operator-controller-manager'"
```

| Setting | Choose it when | What it costs |
| --- | --- | --- |
| `failurePolicy: Fail` | The webhook protects an invariant and a missed check is worse than a blocked write | A webhook outage blocks every matching write |
| `failurePolicy: Ignore` | Something else backstops it: a schema rule, or a controller that tolerates the skip | The check silently doesn't happen during an outage |

Three scoping rules that prevent a webhook fault from becoming a cluster fault:

- **Match only what you own** — a rule on `*/*` or on Pods turns a webhook fault into a cluster fault
- **Leave subresources out** — `tenantenvironments` doesn't match `tenantenvironments/status`, so the controller's status writes bypass the webhook entirely
- **Exclude the controller identity** — the `matchConditions` entry skips requests from the operator's own service account, so finalizer removal never depends on the webhook being up

## Certificates and GitOps drift

The API server requires HTTPS with a SAN matching `<service>.<namespace>.svc`. cert-manager handles issuance and renewal, and controller-runtime reloads the certificate from disk without a restart. One GitOps gotcha: cert-manager rewrites `caBundle` in the live configuration, so Argo CD will report it as drift. Fix with:

```yaml
ignoreDifferences:
  - group: admissionregistration.k8s.io
    kind: ValidatingWebhookConfiguration
    jqPathExpressions:
      - .webhooks[].clientConfig.caBundle
```

## Emergency recovery

The emergency recovery path is deleting the webhook configuration itself:

```bash
kubectl delete validatingwebhookconfiguration tenant-operator-validating-webhook
```

Do that first, then fix the webhook, then restore the configuration. A webhook that can only be repaired while it's working is the design mistake the whole article is about avoiding.

---

## Read the Full Article

The full post covers:

- The complete `ValidatingWebhookConfiguration` and `MutatingWebhookConfiguration` YAML with every field explained
- The full cross-object budget validator implementation in Go, including the `admission.Warnings` pattern
- Why `sideEffects: None` enables server-side dry-run and how to use it for pre-merge CI checks
- The network path differences between EKS (ENI + security group on port 9443) and AKS (Konnectivity tunnel)
- A full failure modes table mapping symptoms to causes and fixes
- Observability: which API server metrics to alert on (`apiserver_admission_webhook_fail_open_count`) and why certificate expiry looks exactly like an outage

**👉 [Admission Webhooks: Validating, Mutating, and the Failure Policy That Can Take Your Cluster Down — Full Article](https://aloknecessary.in/blogs/admission-webhooks-for-operators/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=admission-webhooks-for-operators)**
