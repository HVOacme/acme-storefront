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
