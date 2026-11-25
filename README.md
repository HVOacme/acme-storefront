# acme-poc

A tiny Node.js service used to verify private GitLab onboarding on HVO.
No runtime dependencies: it uses the built-in http module.

## Run locally

```sh
npm start
curl localhost:8080/healthz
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

The repository root has an `hvo.yaml`. HVO builds the Dockerfile, deploys
a small web workload, and uses `/healthz` for readiness and liveness.
Register `https://gitlab.com/OpScaleSolutionACME/acme-poc.git` in the tenant
portal; no platform credential is committed here.
