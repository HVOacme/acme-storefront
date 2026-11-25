# acme-poc

A tiny Node.js service used to verify private GitLab onboarding on HVO.
No runtime dependencies: it uses the built-in http module.

## Run locally

```sh
npm start
curl localhost:8080/healthz
npm test
```

## Endpoints

| Path | Meaning |
|---|---|
| `/` | service name and version |
| `/healthz` | liveness |
| `/readyz` | readiness; turns 503 while draining |
| `/version` | deployed version for release checks |

Set PORT (default 8080) and APP_VERSION (default dev).

## Deploy on HVO

The repository root has an `hvo.yaml`. HVO builds the Dockerfile and deploys
a small web workload. `expose.host` gives prod `https://acme-poc.think-lab.opscale.ir`
and dev `https://dev-acme-poc.think-lab.opscale.ir`; `/healthz` drives the probes.
Register `https://gitlab.com/OpScaleSolutionACME/acme-poc.git` in the tenant
portal; no platform credential is committed here.

## Application lifecycle

- **Startup:** listens on `PORT` (8080 in the image) and reports ready immediately.
- **Liveness:** `GET /healthz` returns 200 while the process is up.
- **Readiness:** `GET /readyz` returns 200, then 503 once shutdown starts.
- **Shutdown:** SIGTERM/SIGINT stops new work, closes idle connections and exits 0; a 10s guard fails loudly if drain stalls.
- **Release checks:** `GET /version` returns `APP_VERSION` (currently `1.0.0`) so a rollout or rollback can be confirmed.
- **Tests:** `npm test` runs the built-in `node:test` suite against a spawned process; no dependencies.
