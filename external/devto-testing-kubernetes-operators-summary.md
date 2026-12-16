---
title: "Testing Operators: envtest, Fake Clients, and the Tests That Actually Catch Controller Bugs"
published: false
description: A controller that passes tests written against a mocked client can still be wrong on every interesting path. Which layer of test sees which bug, and how to write an envtest suite that runs the real manager.
tags: kubernetes, testing, go, devops
canonical_url: https://aloknecessary.in/blogs/testing-kubernetes-operators/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of a layered test pyramid for a Kubernetes controller: a wide base of small glowing nodes (unit tests), a middle band where a controller loop connects to a real API server core (envtest), and a thin top layer showing a full cluster outline (end-to-end). Thin luminous lines pass through each layer and some stop at a layer's boundary, suggesting which bugs each layer can see. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

The usual way to test a controller is to mock the Kubernetes client, call `Reconcile`, and assert that `Create` was invoked with the right arguments. Those tests are fast, they pass, and they verify almost nothing. Controller bugs rarely live in the arguments to `Create`. They live in what the API server does with them: a CEL rule that rejects the object, a status write that never lands because the subresource isn't enabled, a finalizer that blocks a delete, a watch that was never registered so drift goes uncorrected.

None of that exists in a mock. This article sorts operator tests into layers by what each can actually see, then builds the layer that matters most: an `envtest` suite that runs the real manager against a real API server. The running example is a `TenantEnvironment` custom resource that provisions a namespace, a quota and a network policy per tenant.

---

## What Each Layer Can and Can't See

| Layer | API server | Catches | Blind to |
| --- | --- | --- | --- |
| Plain Go tests | None | Desired-state builders, name generation, defaulting helpers | Everything involving the cluster |
| Fake client | Simulated | Branch logic, error paths via injected faults | Admission, CRD schema and CEL, defaulting; generation and finalizer behavior is simplified |
| `envtest` | Real `kube-apiserver` and etcd | Schema and CEL rules, status subresource, generation, finalizers, optimistic concurrency, watches and predicates | Garbage collection, namespace termination, Pods running, anything cloud-side |
| e2e on kind | Real cluster | Webhook TLS and CA injection, RBAC as shipped, the controller image, upgrades | Nothing, but it's slow and coarse |

The `envtest` blind spots cause the most confusing failures. It starts only an API server and etcd. With no kube-controller-manager there is no garbage collector, so deleting an owner doesn't delete its children, and no namespace controller, so a deleted namespace sits in `Terminating` forever. With no scheduler or kubelet, Pods are accepted but never run. Assert on `ownerReferences` instead of waiting for cascade deletion, and use unique names per spec instead of cleaning up namespaces.

---

## Make the Reconciler Testable First

Waiting 30 real seconds for a deletion guard would make every deletion spec crawl. Promote time constants to fields:

```go
type TenantEnvironmentReconciler struct {
    client.Client
    Scheme        *runtime.Scheme
    DeleteRecheck time.Duration // 30s in production, milliseconds in tests
}

// in reconcileDelete:
return ctrl.Result{RequeueAfter: r.DeleteRecheck}, nil
```

The same rule applies to anything a pass reaches for: clocks, random names, and especially cloud clients. Put external systems behind a small interface so unit and `envtest` suites use an in-memory fake, and only a scheduled integration job talks to a real AWS or Azure account.

---

## An envtest Suite That Runs the Real Manager

```go
testEnv = &envtest.Environment{
    CRDDirectoryPaths:     []string{filepath.Join("..", "..", "config", "crd", "bases")},
    ErrorIfCRDPathMissing: true,
}
cfg, err = testEnv.Start() // kube-apiserver + etcd only

mgr, err := ctrl.NewManager(cfg, ctrl.Options{
    Scheme:  scheme.Scheme,
    Metrics: metricsserver.Options{BindAddress: "0"}, // avoid port clashes
})
Expect((&TenantEnvironmentReconciler{
    Client: mgr.GetClient(), Scheme: mgr.GetScheme(),
    DeleteRecheck: 200 * time.Millisecond,
}).SetupWithManager(mgr)).To(Succeed())

go func() {
    defer GinkgoRecover()
    Expect(mgr.Start(ctx)).To(Succeed())
}()
```

Starting the real manager is the point. Calling `Reconcile` directly skips `SetupWithManager`, so a forgotten `Owns(...)`, a predicate that filters the wrong events, or a requeue that never fires all go undetected.

When a spec fails you need two logs. Route the controller's output into Ginkgo's writer so it prints only for failing specs, and set `KUBEBUILDER_ATTACH_CONTROL_PLANE_OUTPUT=true` to stream the API server and etcd logs to the test process.

---

## Specs That Catch Real Bugs

**Drift correction.** This spec fails if `Owns(&networkingv1.NetworkPolicy{})` is ever removed. Comparing UIDs proves the object was recreated rather than merely still present:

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

**Steady state makes no writes.** Once the tenant is `Ready`, a healthy controller stops touching its children, so their `resourceVersion` must hold still. This catches reconcile storms:

```go
Consistently(func(g Gomega) {
    var quota corev1.ResourceQuota
    g.Expect(k8sClient.Get(ctx, key, &quota)).To(Succeed())
    g.Expect(quota.ResourceVersion).To(Equal(settled.ResourceVersion))
}, 3*time.Second, interval).Should(Succeed())
```

**The schema is code, so test it.** CEL rules and enum constraints are enforced by the real API server in `envtest`, which makes them cheap to cover exhaustively. Transition rules such as an immutable field need an update, not just a create.

**The deletion guard end to end.** Nothing schedules Pods in `envtest`, so a Pod stays `Pending` and still counts, which is exactly what the guard needs. An unscheduled Pod is also deleted immediately, so the test doesn't wait on a kubelet.

Two habits keep these from turning flaky. Use `Eventually` for positive assertions and `Consistently` for negative ones, because "it didn't happen" can't be asserted with a single read. And give each spec its own tenant name, since the API server's state is shared across the suite.

---

## Fault Injection Belongs to the Fake Client

`envtest` can't easily make an API server misbehave. The fake client's interceptor can, which makes it the right tool for error paths such as what the controller reports when the quota create fails:

```go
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
```

`WithStatusSubresource` matters: without it the fake client lets status be written through a plain update, hiding exactly the bug the real API server would expose.

---

## Run the Suite Against the Versions You Run

CEL support, validation behavior and policy features differ across Kubernetes minors, and `envtest` lets you pick the API server version through `setup-envtest`. Run the same suite in a CI matrix over the minors your EKS and AKS clusters run, so "works on the newest, breaks on the version my cluster runs" fails in CI instead of in production.

---

## Read the Full Article

The full post covers:

- The `BeforeSuite` and `AfterSuite` setup in full, including scheme registration and log routing
- Convergence, ownership-reference and schema-validation specs with complete code
- Running admission webhooks inside `envtest` with generated certificates, and why to keep that suite separate
- What only a kind-based e2e run can verify, and how to contract-test cloud integrations (IRSA, Pod Identity, Entra Workload ID) on a schedule
- The CI matrix workflow, and a failure-modes table mapping symptoms such as stuck namespaces and "already exists" errors to their causes

**👉 [Testing Operators: envtest, Fake Clients, and the Tests That Actually Catch Controller Bugs — Full Article](https://aloknecessary.in/blogs/testing-kubernetes-operators/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=testing-kubernetes-operators)**
