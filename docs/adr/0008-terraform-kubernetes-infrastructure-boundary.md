# ADR-0008: Terraform owns the cluster and below; `k8s/` owns everything inside it

## Status

Accepted

## Context

Every manifest in `k8s/` — `deployment.yaml`, `postgres.yaml`,
`redis.yaml`, `vault.yaml`, `hpa.yaml`, and the rest — assumes a
Kubernetes cluster, a VPC, and IAM already exist. Until `terraform/`
was added, nothing in this repository was responsible for actually
producing them; a real deployment depended entirely on whoever ran
`kubectl apply` having already built that foundation by hand, with no
record of how.

That gap was more concrete than it sounds. `k8s/hpa.yaml` scales on CPU
and memory utilization, which only works if `metrics-server` is
running in the cluster — and nothing in this repo had ever installed
it. `k8s/prometheus-rules.yaml` is a CRD for a Prometheus Operator that
this repo never ran either; the file says as much in its own header.
Both were defined as if their platform-level prerequisite already
existed, because at the `k8s/`-only stage of this project, nobody owned
provisioning that prerequisite.

Introducing Terraform to close that gap raised an immediate second
question, before a single resource was written: once Terraform exists,
does it stop at producing the cluster, or does it keep going and also
manage what runs inside the cluster — including the add-ons `hpa.yaml`
and `prometheus-rules.yaml` were already silently depending on?

## Decision

Terraform's scope ends at the cluster and everything structurally
below it: VPC/network, IAM, the cluster itself (EKS/GKE/AKS) plus
cluster-*wide* add-ons that are installed once and shared by the whole
cluster rather than owned by any one application (`metrics-server`,
the VPA controller's three components, Prometheus Adapter plus
`kube-prometheus-stack`), managed database/cache/object storage, and
KMS/Key Vault. See
[`../../terraform/README.md`](../../terraform/README.md) and
[`../technical/deployment/infrastructure-as-code.md`](../technical/deployment/infrastructure-as-code.md)
for the full module-by-module breakdown and current status
(`fmt`/`validate`-clean on all three clouds, never yet applied against
a real account).

Everything *inside* the cluster that belongs specifically to this
application stays in [`../../k8s/`](../../k8s/), applied via `kubectl`
(or a GitOps tool later): `Deployment`, `Service`, the `HPA`/`VPA`
*instances* that point at the `omniswitch-api` Deployment (not the
controllers that make `HPA`/`VPA` work at all — those are the add-ons
above), `NetworkPolicy`, `ConfigMap`, `CronJob`. Terraform never touches
these — there is no Kubernetes or Helm provider block anywhere in
`terraform/` pointed at this application's own resources.

The line is: *"does installing/changing this require a human to
approve a plan against account-level infrastructure, or can it ship on
every merge to `main` like the rest of the app?"* The cluster's VPA
controller answers the first way once, at cluster-build time; this
app's own `VerticalPodAutoscaler` CR answers the second way, every time
someone tunes its target.

## Consequences

**What this buys**: infrastructure changes (new VPC CIDR, a bigger node
group, rotating a KMS key) go through `terraform plan` with mandatory
human review before `apply`, matching this repo's existing "no
auto-merge, review is the actual gate" posture — while application
deploys keep moving through `kubectl apply`/CI at normal PR cadence,
unencumbered by that review gate. A single Terraform state holding both
would force every routine `Deployment` change to carry the blast radius
of the VPC it runs in, and make `terraform plan` output noisy enough
that a reviewer could miss the one line that actually matters.

**What this costs**: a resource that's conceptually "the app's" but
physically cluster-wide — the VPA controller is the clearest example —
has to be split across two places by a rule that isn't visible from
either file alone: the *controller* lives in Terraform's
`container-service` module, the *instance* pointed at this app's own
Deployment lives in `k8s/vpa.yaml`. Someone who has only ever opened
`k8s/` could reasonably assume the controller ships with it, the same
way `hpa.yaml` quietly assumed `metrics-server` for as long as nothing
provisioned it.

**The gap this decision actually closes**: assigning cluster-wide
add-ons to Terraform's `container-service` module — rather than
leaving them as a `k8s/`-adjacent, manually-run `helm install` nobody
tracks in state — is what gives `metrics-server`, the VPA components,
and the Prometheus stack an actual owner for the first time. Before
this ADR, `hpa.yaml` and `prometheus-rules.yaml` depended on
infrastructure nothing in the repo was responsible for; after it, that
responsibility has a specific module and a specific file to point at,
even though applying it still waits on real cloud credentials.

**A concrete case the Terraform side of this boundary already
caught**: `terraform validate` rejected an em dash in a security
group's `description` field in `terraform/aws/modules/network/` — AWS
only accepts ASCII punctuation there. That's a small example of the
general case for the `plan`/`apply` review gate existing at all: a
config mistake surfaced before anything was applied, not after.

## Alternatives considered

- **One Terraform state covering both infrastructure and in-cluster
  application resources**, using Terraform's Kubernetes/Helm provider
  for `Deployment`/`Service`/etc. instead of `kubectl`: would mean
  every app-level change (a new env var, a resource limit tweak) runs
  through the same plan/apply review cadence as a VPC change, and ties
  app deploys to Terraform's state-locking semantics instead of
  Kubernetes' own rolling-update mechanics. Rejected because it
  conflates two things with genuinely different change frequency and
  risk profile — the exact anti-pattern `terraform/README.md` already
  calls out.
- **Treat cluster-wide add-ons as a `k8s/` concern** — a one-off
  `helm install` run by hand alongside `kubectl apply`, outside both
  Terraform state and `k8s/`'s own manifests: this is close to the
  status quo this ADR is replacing (`hpa.yaml` already assumed
  `metrics-server` with nobody owning its installation) and was
  rejected for the same reason that status quo was a gap worth closing
  — an untracked, undocumented manual step is how `metrics-server` and
  the Prometheus Operator went missing for this long in the first
  place.
