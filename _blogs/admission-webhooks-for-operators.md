---
title: "Admission Webhooks: Validating, Mutating, and the Failure Policy That Can Take Your Cluster Down"
date: 2026-12-22
last_modified_at: 2026-12-22T14:24:46+05:30
author: Alok Ranjan Daftuar
description: "Every admission webhook is a synchronous dependency in the API server's write path. How to build validating and mutating webhooks with Kubebuilder, scope them so they can't wedge the cluster, and configure failure policy, certificates, and matchConditions correctly."
excerpt: "Webhooks are for what the schema and CEL can't express, and every one is a synchronous dependency in the API server's write path. When you genuinely need one, how to build it, scope it, and keep it from blocking the writes your own controller needs to recover."
keywords: "admission webhook kubernetes, kubebuilder webhook, validating webhook, mutating webhook, failurepolicy kubernetes, keda operator webhook, cert-manager webhook"
twitter_card: "summary_large_image"
categories:
  - devops
tags: [kubernetes-operators, controller-runtime, kubebuilder, crd]
subcategory: kubernetes-operators
series: "Kubernetes Operators in Practice"
series_order: 3
---

Webhooks have a reputation as the proper place for validation. For an operator they're closer to the last resort. Every admission webhook is a network call made synchronously inside the API server's write path, to a Pod you operate, over TLS you have to keep valid. The most consequential line in the whole operator is often a single field, `failurePolicy`, because it decides whether your webhook's bad day becomes your cluster's.

[Why build a custom operator](/blogs/why-build-a-custom-operator/) pushed as much validation as possible into the CRD schema and CEL rules. This article covers what's left over, how to build it with Kubebuilder, and how to scope and deploy it so it can't wedge the system it protects. The running example is still the `TenantEnvironment`.

## Where webhooks still fit

| Need | Where it lives |
| --- | --- |
| Range, enum, regex, immutability, or a cross-field rule on one object | CRD schema and CEL (`x-kubernetes-validations`) |
| A static default value | `default:` in the CRD schema |
| A default that depends on another field | Mutating webhook (CRD defaults are literals) |
| Validation that must look at other objects, such as an aggregate across all tenants | Validating webhook (CEL can't list objects) |
| Validation that calls an external system | Validating webhook, with great caution |
| Policy over resources you don't own (Pods, Deployments) | ValidatingAdmissionPolicy first, webhook if it can't express the rule |

The two CEL options differ in who owns the rule. Rules inside the CRD ship with the type and apply to every cluster that installs it. A ValidatingAdmissionPolicy is a separate cluster object that binds a rule to kinds you don't control, so it suits platform policy rather than an operator's own API. Kubernetes has been adding a CEL-based mutating equivalent too, but check which release your EKS and AKS clusters run before depending on it.

Conversion webhooks are a third kind, needed only when a CRD serves multiple schema versions, and they follow different rules. This article is about admission.

The `TenantEnvironment` from the first article already contains a case that needs one. Its `maxPods` field carries a static default of 50, and its CEL rule caps the sandbox tier at 20. A sandbox tenant that omits `maxPods` gets 50 and is rejected by its own rule. What's wanted is a default that depends on `tier`, which a literal can't express. Drop the default marker and let the CEL rule tolerate an unset value:

```go
// MaxPods caps total Pods in the tenant namespace. Unset means "default by tier".
// +kubebuilder:validation:Minimum=1
// +kubebuilder:validation:Maximum=500
MaxPods int32 `json:"maxPods,omitempty"`

// On the spec type:
// +kubebuilder:validation:XValidation:rule="!has(self.maxPods) || self.tier != 'sandbox' || self.maxPods <= 20",message="sandbox tier is capped at 20 pods"
```

## Where in the request this runs

```text
kubectl apply ─► authn / authz
              ─► mutating webhooks        (called serially; may be reinvoked)
              ─► schema validation        (OpenAPI + CEL rules)
              ─► validating webhooks      (called in parallel)
              ─► persisted to etcd
```

Mutation comes before schema validation, so a defaulting webhook can fix an object the schema would otherwise reject. It also means mutating handlers must be idempotent, since the API server may call them again after another webhook changes the object.

## Building both with Kubebuilder

```bash
kubebuilder create webhook --group platform --version v1alpha1 \
  --kind TenantEnvironment --defaulting --programmatic-validation
```

That scaffolds `api/v1alpha1/tenantenvironment_webhook.go`, the `+kubebuilder:webhook` markers, and the manifests. The defaulter fills `maxPods` from the tier:

```go
var tierDefaults = map[string]int32{"sandbox": 20, "standard": 50, "restricted": 100}

// effectiveMaxPods is shared by the webhook AND the controller (see below).
func effectiveMaxPods(t *TenantEnvironment) int32 {
    if t.Spec.MaxPods > 0 {
        return t.Spec.MaxPods
    }
    return tierDefaults[t.Spec.Tier]
}

type TenantEnvironmentDefaulter struct{}

var _ webhook.CustomDefaulter = &TenantEnvironmentDefaulter{}

// Idempotent: it only fills a value that is unset.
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

The validator enforces a per-tier pod budget across all tenants, which is exactly the "needs other objects" case:

```go
type TenantEnvironmentValidator struct {
    Client      client.Reader    // cache-backed
    TierBudgets map[string]int32 // total pods allowed per tier
}

var _ webhook.CustomValidator = &TenantEnvironmentValidator{}

func (v *TenantEnvironmentValidator) ValidateCreate(ctx context.Context, obj runtime.Object) (admission.Warnings, error) {
    return v.checkBudget(ctx, obj.(*TenantEnvironment))
}

func (v *TenantEnvironmentValidator) ValidateUpdate(ctx context.Context, _, newObj runtime.Object) (admission.Warnings, error) {
    t := newObj.(*TenantEnvironment)
    if !t.DeletionTimestamp.IsZero() {
        return nil, nil // never block the controller removing its own finalizer
    }
    return v.checkBudget(ctx, t)
}

func (v *TenantEnvironmentValidator) ValidateDelete(context.Context, runtime.Object) (admission.Warnings, error) {
    return nil, nil
}

func (v *TenantEnvironmentValidator) checkBudget(ctx context.Context, t *TenantEnvironment) (admission.Warnings, error) {
    var all TenantEnvironmentList
    if err := v.Client.List(ctx, &all); err != nil {
        return nil, err // a plain error DENIES the request; see below
    }
    var used int32
    for i := range all.Items {
        if o := &all.Items[i]; o.Name != t.Name && o.Spec.Tier == t.Spec.Tier {
            used += effectiveMaxPods(o)
        }
    }
    want, budget := effectiveMaxPods(t), v.TierBudgets[t.Spec.Tier]
    if used+want > budget {
        return nil, apierrors.NewInvalid(
            schema.GroupKind{Group: "platform.example.org", Kind: "TenantEnvironment"}, t.Name,
            field.ErrorList{field.Invalid(field.NewPath("spec", "maxPods"), want,
                fmt.Sprintf("tier %q has %d of %d pods allocated", t.Spec.Tier, used, budget))})
    }
    if want > 200 {
        return admission.Warnings{"maxPods above 200 is unusual; confirm the quota request"}, nil
    }
    return nil, nil
}
```

Three details in there are deliberate:

- **The deletion early return.** The controller removes its finalizer with an `UPDATE`, and that request passes through this webhook. If the validator rejected it, or the webhook was unreachable under `Fail`, a deleting tenant would sit in `Terminating` forever. This is the finalizer wedge from [the reconciliation loop article](/blogs/reconciliation-loop-mechanics/) arriving by a different route.
- **A plain error is a denial.** `failurePolicy` governs only the case where the API server can't get an answer at all: timeouts, connection errors, bad TLS. An error returned from a handler is a *response* that denies the request. Choose deliberately whether a failed lookup should fail closed or open.
- **Warnings.** `admission.Warnings` surface in `kubectl` output without rejecting anything, useful for "allowed, but you probably didn't mean this."

Wiring is `ctrl.NewWebhookManagedBy(mgr).For(&TenantEnvironment{}).WithDefaulter(...).WithValidator(...).Complete()` in `main.go`. The builder's exact shape has shifted across recent controller-runtime releases, so use what `kubebuilder create webhook` scaffolds for your version. The handler logic above is the stable part.

### Admission is a gate, not a lock

Two tenants created at the same moment can both pass the budget check, each seeing the other as not yet persisted, and together exceed it. A webhook can't serialize writes. Treat budget validation as a fast, friendly rejection, and have the controller re-check during reconcile and report an `OverBudget` condition. The same reasoning applies to the defaulter: if it's skipped, the controller must still behave. That's why `effectiveMaxPods` lives in one shared function. The controller's `ensureQuota` should call it rather than read `Spec.MaxPods` directly, so a skipped defaulting webhook never produces a zero-pod quota.

That also exposes an honest limit of this example: because the controller already computes the effective value, the defaulting webhook is optional. What it buys is visibility, since `kubectl get -o yaml` and GitOps diffs show the real number instead of an empty field. If that isn't worth running a mutating webhook for, drop it and keep `effectiveMaxPods`. The controller behaves identically, and one fewer webhook is one fewer thing to keep available.

## Failure policy and blast radius

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: tenant-operator-validating-webhook
  annotations:
    cert-manager.io/inject-ca-from: tenant-operator-system/tenant-operator-webhook-cert
webhooks:
  - name: vtenantenvironment.platform.example.org
    admissionReviewVersions: [v1]
    sideEffects: None
    failurePolicy: Fail          # protects a budget invariant
    timeoutSeconds: 5            # default is 10, max 30; this is in the write path
    clientConfig:
      service:
        name: tenant-operator-webhook-service
        namespace: tenant-operator-system
        path: /validate-platform-example-org-v1alpha1-tenantenvironment
    rules:
      - apiGroups: [platform.example.org]
        apiVersions: [v1alpha1]
        operations: [CREATE, UPDATE]
        resources: [tenantenvironments]      # deliberately NOT tenantenvironments/status
    matchConditions:                         # CEL; GA in Kubernetes 1.30
      - name: exclude-controller
        expression: "request.userInfo.username != 'system:serviceaccount:tenant-operator-system:tenant-operator-controller-manager'"
```

The mutating counterpart differs in the ways that matter:

```yaml
  - name: mtenantenvironment.platform.example.org
    failurePolicy: Ignore        # the controller computes the same default if this is skipped
    reinvocationPolicy: Never
```

| Setting | Choose it when | What it costs |
| --- | --- | --- |
| `failurePolicy: Fail` | The webhook protects an invariant and a missed check is worse than a blocked write | A webhook outage blocks every matching write |
| `failurePolicy: Ignore` | Something else backstops it: a schema rule, or a controller that tolerates the skip | The check silently doesn't happen during an outage |

Scope is the other half of the blast radius:

- **Match only what you own.** `rules` should name your CRD and the operations you handle. A rule on `*/*` or on Pods turns a webhook fault into a cluster fault.
- **Leave subresources out.** `tenantenvironments` doesn't match `tenantenvironments/status`, so the controller's status writes bypass the webhook entirely. Listing `*` would route them through it, and an outage would block status updates.
- **Exclude the controller.** The `matchConditions` entry skips requests from the operator's own identity, so its writes, including finalizer removal, never depend on the webhook being up.
- **Namespaced matches need a `namespaceSelector`.** `TenantEnvironment` is cluster-scoped, where the selector doesn't apply. For a webhook over namespaced kinds, exclude `kube-system` and the operator's own namespace, or the webhook can block the Pods it needs in order to start.
- **Keep handlers cheap.** The call is synchronous in the client's request. Serve lookups from the informer cache, and never call a slow external system on this path.

Because Kubebuilder's manager serves the webhook on every replica regardless of leader election, running two or more replicas with a PodDisruptionBudget and zone anti-affinity gives you a highly available webhook.

## Dry runs and observability

`sideEffects: None` isn't just boilerplate. It declares that the webhook writes nothing outside the request, which is what makes it legal to call during server-side dry-run. That gives CI a cheap pre-merge check: `kubectl apply --dry-run=server -f tenants/` sends the manifests through the real admission chain, webhooks included, without persisting anything, so a budget violation fails the pull request instead of the sync. A webhook that did write elsewhere would need `sideEffects: NoneOnDryRun` and handling for the dry-run flag.

Watch the webhook from both sides. Where your platform exposes API server metrics, `apiserver_admission_webhook_fail_open_count` is the important one: it counts requests that skipped an `Ignore` webhook, the otherwise silent half of an outage. Pair it with `apiserver_admission_webhook_admission_duration_seconds` and alert when p99 approaches `timeoutSeconds`. On the operator side, `controller_runtime_webhook_requests_total` and `controller_runtime_webhook_latency_seconds` show what the handlers actually see. Add certificate expiry to the same dashboard, since an expired certificate under `Fail` looks exactly like an outage.

## Certificates

The API server requires HTTPS, and the serving certificate must carry a SAN matching `<service>.<namespace>.svc`. The conventional answer is cert-manager issuing the certificate and injecting the CA into the webhook configuration through the `inject-ca-from` annotation shown above:

```yaml
apiVersion: cert-manager.io/v1
kind: Issuer
metadata:
  name: selfsigned-issuer
  namespace: tenant-operator-system
spec:
  selfSigned: {}
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: tenant-operator-webhook-cert
  namespace: tenant-operator-system
spec:
  secretName: webhook-server-cert
  dnsNames:
    - tenant-operator-webhook-service.tenant-operator-system.svc
    - tenant-operator-webhook-service.tenant-operator-system.svc.cluster.local
  issuerRef:
    kind: Issuer
    name: selfsigned-issuer
```

cert-manager renews the certificate, and controller-runtime's webhook server reloads it from disk without a restart. Two operational notes. An expired or mismatched certificate under `Fail` blocks writes just like an outage, so alert on expiry. And because cert-manager rewrites `caBundle` in the live configuration, a GitOps controller will report that field as drift. Tell Argo CD to ignore it:

```yaml
ignoreDifferences:
  - group: admissionregistration.k8s.io
    kind: ValidatingWebhookConfiguration
    jqPathExpressions:
      - .webhooks[].clientConfig.caBundle
```

## The network path on EKS and AKS

On EKS, the managed control plane reaches your webhook through ENIs in your subnets. Kubebuilder's server listens on port 9443, and a node security group that only admits 443 and 10250 from the control plane produces timeouts rather than a clear error. Allow the webhook's target port from the cluster security group.

On AKS, API-server-to-Pod traffic travels through the Konnectivity tunnel, so inbound NSG rules are rarely the cause; unhealthy `konnectivity-agent` Pods in `kube-system` are. AKS also runs an admissions enforcer that can adjust webhook configurations to exclude system namespaces. If a webhook behaves differently than the manifest says, check the current AKS documentation for that behavior and its opt-out.

## Failure modes worth recognizing

| Symptom | Cause | Fix |
| --- | --- | --- |
| `failed calling webhook ... no endpoints available for service` | Webhook Pods down or not ready, under `Fail` | Multiple replicas and a PDB; in an emergency, delete the webhook configuration |
| `context deadline exceeded` | Slow handler, or a blocked network path (EKS node security group on 9443) | Shorter work, cache-backed reads, security group rule |
| `x509: certificate signed by unknown authority` | `caBundle` stale or overwritten | cert-manager injection; GitOps `ignoreDifferences` on `caBundle` |
| Resource stuck in `Terminating` after enabling the webhook | The validator rejects or can't be reached for the finalizer-removal update | Allow updates when `DeletionTimestamp` is set; exclude the controller identity |
| Writes failing across the cluster | Webhook rules too broad, or it matches its own Pods | Narrow `rules`; add `namespaceSelector` for namespaced kinds |

The emergency recovery path is deleting the webhook configuration itself. It's the one action that removes the dependency and restores writes, and it works because the configuration lives in the API, not in the webhook:

```bash
kubectl delete validatingwebhookconfiguration tenant-operator-validating-webhook
```

Do that first, then fix the webhook, then restore the configuration. A webhook that can only be repaired while it's working is the design mistake this whole article is about avoiding.
