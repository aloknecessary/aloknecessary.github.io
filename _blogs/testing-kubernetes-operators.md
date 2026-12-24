---
title: "Testing Operators: envtest, Fake Clients, and the Tests That Actually Catch Controller Bugs"
date: 2026-12-16
last_modified_at: 2026-12-16T12:40:00+05:30
author: Alok Ranjan Daftuar
description: "How to test a Kubernetes operator at the layer that can actually see each bug: pure functions, the fake client with fault injection, an envtest suite that runs the real manager against a real API server, webhook tests, and a small kind-based e2e run."
excerpt: "A controller that passes tests written against a mocked client can still be wrong on every interesting path, because the interesting behavior lives in the API server. Which layer of test sees which bug, and how to write each one."
keywords: "testing kubernetes operators, envtest, controller-runtime fake client, kubebuilder tests, ginkgo gomega, setup-envtest, admission webhook testing, operator e2e kind"
twitter_card: "summary_large_image"
categories:
  - devops
tags: [kubernetes-operators, controller-runtime, kubebuilder, operator-pattern, envtest, testing]
subcategory: kubernetes-operators
series: "Kubernetes Operators in Practice"
series_order: 4
---

The usual way to test a controller is to mock the Kubernetes client, call `Reconcile`, and assert that `Create` was invoked with the right arguments. Those tests are fast, they pass, and they verify almost nothing. Controller bugs rarely live in the arguments to `Create`. They live in what the API server does with them: a CEL rule that rejects the object, a status write that never lands because the subresource isn't enabled, a finalizer that blocks a delete, a watch that was never registered so drift goes uncorrected.

None of that exists in a mock. This article sorts operator tests into layers by what each can actually see, then builds the layer that matters most, an `envtest` suite that runs the real manager against a real API server. The running example is still the `TenantEnvironment`, and the specs assume the revised schema from [the admission webhooks article](/blogs/admission-webhooks-for-operators/), where an unset `maxPods` is legal.

## What each layer can and can't see

| Layer | API server | Catches | Blind to |
| --- | --- | --- | --- |
| Plain Go tests | None | Desired-state builders, `effectiveMaxPods`, name generation | Everything involving the cluster |
| Fake client | Simulated | Branch logic, error paths via injected faults | Admission, CRD schema and CEL, defaulting; generation and finalizer behavior is simplified |
| `envtest` | Real `kube-apiserver` and etcd | Schema and CEL rules, defaulting, status subresource, generation, finalizers, optimistic concurrency, watches and predicates | Garbage collection, namespace termination, Pods running, anything cloud-side |
| e2e on kind | Real cluster | Webhook TLS and CA injection, RBAC as shipped, the controller image, upgrades | Nothing, but it's slow and coarse |

The `envtest` blind spots deserve a closer look because they cause the most confusing failures. It starts only an API server and etcd. With no kube-controller-manager there's no garbage collector, so deleting an owner doesn't delete its children, and no namespace controller, so a deleted namespace sits in `Terminating` forever. With no scheduler or kubelet, Pods are accepted but never run. Assert on `ownerReferences` instead of waiting for cascade deletion, and use unique names per spec instead of cleaning up namespaces.

## Start with the cheapest layer

Anything that can be a pure function should be, because then it needs no cluster at all. `effectiveMaxPods` from the webhooks article is the model: the controller and the defaulter share it, so one table-driven test covers both.

```go
func TestEffectiveMaxPods(t *testing.T) {
    cases := []struct {
        name string
        spec platformv1alpha1.TenantEnvironmentSpec
        want int32
    }{
        {"explicit value wins", platformv1alpha1.TenantEnvironmentSpec{Tier: "sandbox", MaxPods: 15}, 15},
        {"unset falls back to the tier default", platformv1alpha1.TenantEnvironmentSpec{Tier: "restricted"}, 100},
        {"unknown tier yields zero", platformv1alpha1.TenantEnvironmentSpec{Tier: "gold"}, 0},
    }
    for _, tc := range cases {
        t.Run(tc.name, func(t *testing.T) {
            got := effectiveMaxPods(&platformv1alpha1.TenantEnvironment{Spec: tc.spec})
            if got != tc.want {
                t.Fatalf("got %d, want %d", got, tc.want)
            }
        })
    }
}
```

The last case documents a decision rather than a happy path: an unknown tier is rejected by the schema before it can reach the controller, so returning zero here is a safe floor, not a feature.

## Make the reconciler testable first

Waiting 30 real seconds for the deletion guard from [the reconciliation loop article](/blogs/reconciliation-loop-mechanics/) would make every deletion spec crawl. Promote time constants to fields:

```go
type TenantEnvironmentReconciler struct {
    client.Client
    Scheme        *runtime.Scheme
    DeleteRecheck time.Duration // 30s in production, milliseconds in tests
}

// in reconcileDelete:
return ctrl.Result{RequeueAfter: r.DeleteRecheck}, nil
```

The same rule applies to anything the pass reaches for: clocks, random names, and especially cloud clients. Put external systems behind a small interface (`IdentityBinder` with `Ensure` and `Remove`, say) so unit and `envtest` suites use an in-memory fake, and only a scheduled integration job talks to a real AWS or Azure account.

## An envtest suite that runs the real manager

```go
var (
    cfg       *rest.Config
    k8sClient client.Client
    testEnv   *envtest.Environment
    ctx       context.Context
    cancel    context.CancelFunc
)

var _ = BeforeSuite(func() {
    ctx, cancel = context.WithCancel(context.Background())

    testEnv = &envtest.Environment{
        CRDDirectoryPaths:     []string{filepath.Join("..", "..", "config", "crd", "bases")},
        ErrorIfCRDPathMissing: true,
    }
    var err error
    cfg, err = testEnv.Start() // kube-apiserver + etcd only
    Expect(err).NotTo(HaveOccurred())

    Expect(platformv1alpha1.AddToScheme(scheme.Scheme)).To(Succeed())
    k8sClient, err = client.New(cfg, client.Options{Scheme: scheme.Scheme})
    Expect(err).NotTo(HaveOccurred())

    mgr, err := ctrl.NewManager(cfg, ctrl.Options{
        Scheme:  scheme.Scheme,
        Metrics: metricsserver.Options{BindAddress: "0"}, // avoid port clashes
    })
    Expect(err).NotTo(HaveOccurred())
    Expect((&TenantEnvironmentReconciler{
        Client: mgr.GetClient(), Scheme: mgr.GetScheme(),
        DeleteRecheck: 200 * time.Millisecond,
    }).SetupWithManager(mgr)).To(Succeed())

    go func() {
        defer GinkgoRecover()
        Expect(mgr.Start(ctx)).To(Succeed())
    }()
})

var _ = AfterSuite(func() {
    cancel()
    Expect(testEnv.Stop()).To(Succeed())
})
```

Starting the real manager is the point. Calling `Reconcile` directly skips `SetupWithManager`, so a forgotten `Owns(...)`, a predicate that filters the wrong events, or a requeue that never fires all go undetected. Kubebuilder scaffolds this suite, and `make test` uses `setup-envtest` to download matching API server binaries.

When a spec fails, you need two logs. Route the controller's output into Ginkgo's writer in `BeforeSuite`, so it prints only for failing specs:

```go
ctrl.SetLogger(zap.New(zap.WriteTo(GinkgoWriter), zap.UseDevMode(true)))
```

For the API server's side of the story, such as admission rejections and CEL evaluation errors, set `KUBEBUILDER_ATTACH_CONTROL_PLANE_OUTPUT=true`, which streams the API server and etcd logs to the test process.

## Specs that catch real bugs

All of these assume a `newTenant(name, tier)` helper that builds a `TenantEnvironment` with `owner: billing-team`.

**Convergence, including the skipped-webhook path.** The suite installs no webhooks, so this spec doubles as proof that the controller doesn't depend on the defaulter:

```go
It("provisions a tier-default quota and reports Ready", func() {
    tenv := newTenant("billing-dev", "sandbox")
    Expect(k8sClient.Create(ctx, tenv)).To(Succeed())

    Eventually(func(g Gomega) {
        var quota corev1.ResourceQuota
        key := types.NamespacedName{Namespace: "tenant-billing-dev", Name: "tenant-quota"}
        g.Expect(k8sClient.Get(ctx, key, &quota)).To(Succeed())
        g.Expect(quota.Spec.Hard.Pods().Value()).To(Equal(int64(20)))
    }, timeout, interval).Should(Succeed())

    Eventually(func(g Gomega) {
        g.Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(tenv), tenv)).To(Succeed())
        ready := meta.FindStatusCondition(tenv.Status.Conditions, "Ready")
        g.Expect(ready).NotTo(BeNil())
        g.Expect(ready.Status).To(Equal(metav1.ConditionTrue))
        g.Expect(ready.ObservedGeneration).To(Equal(tenv.Generation))
    }, timeout, interval).Should(Succeed())
})
```

**Drift correction.** This is the spec that fails if `Owns(&networkingv1.NetworkPolicy{})` is ever removed. Comparing UIDs proves the object was recreated rather than merely still present:

```go
It("recreates a deleted NetworkPolicy", func() {
    Expect(k8sClient.Create(ctx, newTenant("checkout-dev", "standard"))).To(Succeed())
    key := types.NamespacedName{Namespace: "tenant-checkout-dev", Name: "default-deny"}

    var original networkingv1.NetworkPolicy
    Eventually(func() error { return k8sClient.Get(ctx, key, &original) }, timeout, interval).Should(Succeed())
    Expect(k8sClient.Delete(ctx, &original)).To(Succeed())

    Eventually(func(g Gomega) {
        var recreated networkingv1.NetworkPolicy
        g.Expect(k8sClient.Get(ctx, key, &recreated)).To(Succeed())
        g.Expect(recreated.UID).NotTo(Equal(original.UID))
    }, timeout, interval).Should(Succeed())
})
```

**Ownership, since garbage collection isn't there to prove it.** Cascade deletion can't be observed in `envtest`, but the reference that triggers it can be checked directly:

```go
It("sets a controller owner reference on the children", func() {
    tenv := newTenant("owned-dev", "standard")
    Expect(k8sClient.Create(ctx, tenv)).To(Succeed())

    Eventually(func(g Gomega) {
        var quota corev1.ResourceQuota
        key := types.NamespacedName{Namespace: "tenant-owned-dev", Name: "tenant-quota"}
        g.Expect(k8sClient.Get(ctx, key, &quota)).To(Succeed())
        g.Expect(metav1.IsControlledBy(&quota, tenv)).To(BeTrue())
    }, timeout, interval).Should(Succeed())
})
```

Run the same check for each child type through a small table of getters. A missing owner reference means orphaned objects on delete and a silently dead `Owns()` watch.

**Steady state makes no writes.** This is the spec that catches the reconcile storm from [the reconciliation loop article](/blogs/reconciliation-loop-mechanics/). Once the tenant is `Ready`, a healthy controller stops touching its children, so their `resourceVersion` must hold still:

```go
It("makes no further writes once converged", func() {
    tenv := newTenant("steady-dev", "standard")
    Expect(k8sClient.Create(ctx, tenv)).To(Succeed())
    key := types.NamespacedName{Namespace: "tenant-steady-dev", Name: "tenant-quota"}

    Eventually(func(g Gomega) {
        g.Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(tenv), tenv)).To(Succeed())
        g.Expect(meta.IsStatusConditionTrue(tenv.Status.Conditions, "Ready")).To(BeTrue())
    }, timeout, interval).Should(Succeed())

    var settled corev1.ResourceQuota
    Expect(k8sClient.Get(ctx, key, &settled)).To(Succeed())

    Consistently(func(g Gomega) {
        var quota corev1.ResourceQuota
        g.Expect(k8sClient.Get(ctx, key, &quota)).To(Succeed())
        g.Expect(quota.ResourceVersion).To(Equal(settled.ResourceVersion))
    }, 3*time.Second, interval).Should(Succeed())
})
```

Assert the same on the `TenantEnvironment`'s own `resourceVersion` to catch status write loops. It works in `envtest` precisely because no quota controller is running to touch the quota's status.

**The schema is code, so test it.** CEL rules and enum constraints are enforced by the real API server in `envtest`, which makes them cheap to cover exhaustively. Transition rules need an update, not just a create:

```go
DescribeTable("API validation",
    func(name string, spec platformv1alpha1.TenantEnvironmentSpec, want string) {
        err := k8sClient.Create(ctx, &platformv1alpha1.TenantEnvironment{
            ObjectMeta: metav1.ObjectMeta{Name: name}, Spec: spec})
        Expect(err).To(MatchError(ContainSubstring(want)))
    },
    Entry("sandbox over cap", "v-cap",
        platformv1alpha1.TenantEnvironmentSpec{Owner: "billing-team", Tier: "sandbox", MaxPods: 40},
        "sandbox tier is capped at 20 pods"),
    Entry("unknown tier", "v-tier",
        platformv1alpha1.TenantEnvironmentSpec{Owner: "billing-team", Tier: "gold"}, "Unsupported value"),
    Entry("owner too short", "v-owner",
        platformv1alpha1.TenantEnvironmentSpec{Owner: "ab"}, "at least 3 chars"),
)

It("rejects changing the owner", func() {
    tenv := newTenant("immutable-dev", "standard")
    Expect(k8sClient.Create(ctx, tenv)).To(Succeed())
    tenv.Spec.Owner = "other-team"
    Expect(k8sClient.Update(ctx, tenv)).To(MatchError(ContainSubstring("owner is immutable")))
})
```

**The deletion guard end to end.** Because nothing schedules Pods in `envtest`, the Pod stays `Pending` and still counts, which is exactly what the guard needs. An unscheduled Pod is also deleted immediately, so the test doesn't wait on a kubelet:

```go
It("blocks deletion while Pods exist, then completes", func() {
    tenv := newTenant("pay-dev", "standard")
    Expect(k8sClient.Create(ctx, tenv)).To(Succeed())
    ns := "tenant-pay-dev"
    Eventually(func() error {
        return k8sClient.Get(ctx, types.NamespacedName{Name: ns}, &corev1.Namespace{})
    }, timeout, interval).Should(Succeed())

    container := corev1.Container{Name: "app", Image: "registry.k8s.io/pause:3.10"}
    pod := &corev1.Pod{
        ObjectMeta: metav1.ObjectMeta{Name: "app", Namespace: ns},
        Spec:       corev1.PodSpec{Containers: []corev1.Container{container}},
    }
    Expect(k8sClient.Create(ctx, pod)).To(Succeed())
    Expect(k8sClient.Delete(ctx, tenv)).To(Succeed())

    Eventually(func(g Gomega) {
        g.Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(tenv), tenv)).To(Succeed())
        g.Expect(meta.FindStatusCondition(tenv.Status.Conditions, "Ready").Reason).To(Equal("DeletionBlocked"))
    }, timeout, interval).Should(Succeed())
    Consistently(func() error {
        return k8sClient.Get(ctx, client.ObjectKeyFromObject(tenv), tenv)
    }, time.Second, interval).Should(Succeed()) // still there

    Expect(k8sClient.Delete(ctx, pod)).To(Succeed())
    Eventually(func() bool {
        return apierrors.IsNotFound(k8sClient.Get(ctx, client.ObjectKeyFromObject(tenv), tenv))
    }, timeout, interval).Should(BeTrue())
})
```

Two habits keep these from turning flaky. Use `Eventually` for positive assertions and `Consistently` for negative ones: "it didn't happen" can't be asserted with a single read. And give each spec its own tenant name, since the API server's state is shared across the suite.

## Fault injection belongs to the fake client

`envtest` can't easily make an API server misbehave. The fake client's interceptor can, which makes it the right tool for error paths: what the controller reports when the quota create fails.

```go
func TestQuotaFailureSetsNotReady(t *testing.T) {
    g := NewWithT(t)
    tenv := &platformv1alpha1.TenantEnvironment{
        ObjectMeta: metav1.ObjectMeta{Name: "billing-dev"},
        Spec:       platformv1alpha1.TenantEnvironmentSpec{Owner: "billing-team", Tier: "standard"},
    }
    c := fake.NewClientBuilder().WithScheme(scheme.Scheme).
        WithObjects(tenv).
        WithStatusSubresource(&platformv1alpha1.TenantEnvironment{}).
        WithInterceptorFuncs(interceptor.Funcs{
            Create: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
                if _, ok := obj.(*corev1.ResourceQuota); ok {
                    return apierrors.NewServiceUnavailable("etcd unavailable")
                }
                return cl.Create(ctx, obj, opts...)
            },
        }).Build()

    r := &TenantEnvironmentReconciler{Client: c, Scheme: scheme.Scheme}
    _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: client.ObjectKeyFromObject(tenv)})
    g.Expect(err).To(HaveOccurred())

    var got platformv1alpha1.TenantEnvironment
    g.Expect(c.Get(context.Background(), client.ObjectKeyFromObject(tenv), &got)).To(Succeed())
    g.Expect(meta.FindStatusCondition(got.Status.Conditions, "Ready").Reason).To(Equal("ReconcileFailed"))
}
```

`WithStatusSubresource` matters: without it the fake client lets status be written through a plain update, hiding exactly the bug the real API server would expose. The same interceptor can inject conflicts and throttling errors to confirm the retry behavior from the reconciliation loop article.

## Testing the webhooks you wrote

`envtest` can run admission webhooks too. It generates serving certificates and rewrites the webhook configuration to point at your local process, so the handlers are exercised through the real admission chain, including the interaction that matters most: the validator must let the controller's finalizer removal through.

```go
testEnv = &envtest.Environment{
    CRDDirectoryPaths:     []string{filepath.Join("..", "..", "config", "crd", "bases")},
    ErrorIfCRDPathMissing: true,
    WebhookInstallOptions: envtest.WebhookInstallOptions{
        Paths: []string{filepath.Join("..", "..", "config", "webhook")},
    },
}
// ...after testEnv.Start():
wh := testEnv.WebhookInstallOptions
mgr, err := ctrl.NewManager(cfg, ctrl.Options{
    Scheme: scheme.Scheme,
    WebhookServer: webhook.NewServer(webhook.Options{
        Host: wh.LocalServingHost, Port: wh.LocalServingPort, CertDir: wh.LocalServingCertDir,
    }),
})
```

Keep the webhook suite separate from the controller suite. The controller suite then keeps proving the controller works with no webhooks at all, while the webhook suite covers budget rejection, the tier-based defaulting, and the deletion early return.

## What only a real cluster can tell you

A kind-based e2e suite earns its slow runtime on what `envtest` can't reproduce: cert-manager issuing the webhook certificate and injecting the CA, the controller's RBAC exactly as generated from markers, the image that actually ships, and upgrading from the previous release with existing resources in place. Keep it to a handful of scenarios.

Cloud integration is a separate axis. IRSA, EKS Pod Identity, and Entra Workload ID can't be exercised in `envtest` or kind. Test the controller's logic against the in-memory fake behind your interface, and run contract tests for the real implementations on a schedule against a sandbox AWS account and Azure subscription, so a cloud API change fails a nightly job rather than a tenant deletion.

## Run the suite against the versions you run

CEL support, validation behavior, and policy features differ across Kubernetes minors, and `envtest` lets you pick the API server version. A matrix catches "works on the newest, breaks on the version my cluster runs":

```yaml
jobs:
  envtest:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        k8s: ["1.35.x", "1.36.x", "1.37.x"]   # use the minors your EKS and AKS clusters run
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-go@v7
        with:
          go-version-file: go.mod
      - run: go install sigs.k8s.io/controller-runtime/tools/setup-envtest@latest   # pin in your repo
      - run: |
          KUBEBUILDER_ASSETS="$(setup-envtest use {% raw %}${{ matrix.k8s }}{% endraw %} -p path)" go test ./... -v
```

## Failure modes worth recognizing

| Symptom | Cause | Fix |
| --- | --- | --- |
| A spec hangs cleaning up a namespace | No namespace controller in `envtest` | Don't delete namespaces; use unique names per spec |
| Cascade-delete assertion never passes | No garbage collector | Assert on `ownerReferences`, not on child disappearance |
| Passes locally, fails with "already exists" | Shared API server state across specs | Unique names; `DeferCleanup` for objects you create |
| Suite takes minutes | Real `RequeueAfter` constants | Inject durations as reconciler fields |
| Negative assertion passes trivially | Single read instead of waiting | `Consistently` over a window |
| Webhook specs fail with TLS or connection errors | Manager not using `envtest`'s generated certs and port | Use `WebhookInstallOptions` values for the server |
| Status assertions pass in fake, fail for real | Fake client without `WithStatusSubresource` | Enable it, or assert status in `envtest` |

Test the API server's behavior with the API server, your branches with fakes, and the deployment with a deployment. Every layer you skip becomes a bug that ships and is found in a cluster that isn't yours.
