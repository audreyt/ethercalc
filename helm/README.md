# EtherCalc Helm chart

Helm chart for self-hosting [EtherCalc](https://ethercalc.net/) on Kubernetes.

## Install

```bash
helm install my-ethercalc ./helm
```

Or with overrides:

```bash
helm install my-ethercalc ./helm \
  --set secrets.key="$(openssl rand -hex 32)" \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host=ethercalc.example.com \
  --set ingress.hosts[0].paths[0].path=/ \
  --set ingress.hosts[0].paths[0].pathType=Prefix
```

## Why this chart is single-replica

EtherCalc's self-host image runs a single `workerd serve` process that
owns all Durable Object state locally under `/data`. Two pods sharing
the same PVC will corrupt rooms silently — standalone workerd has no
consensus layer, so a second writer can overwrite the first's view of a
sheet with no conflict detection. The chart enforces `replicas: 1` and
`strategy: Recreate`.

If you need horizontal scale, deploy to **Cloudflare Workers + Durable
Objects** via `wrangler deploy` — DO placement gives you per-room
consistency automatically. See the repo-root `README.md` for that
path.

## Configuration

See `values.yaml` for the full list. Common overrides:

| Key                      | Default                  | Effect                                                |
| ------------------------ | ------------------------ | ----------------------------------------------------- |
| `image.tag`              | (Chart.yaml appVersion)  | Pin to a specific EtherCalc release.                  |
| `persistence.enabled`    | `true`                   | Provision a PVC at `/data`.                           |
| `persistence.size`       | `10Gi`                   | PVC size.                                             |
| `persistence.storageClass` | `""` (cluster default) | Override storage class.                               |
| `config.basepath`        | `""`                     | URL prefix when behind a reverse proxy.               |
| `config.disableRoomIndex` | `true`                  | Hide `/_rooms*` and `/_exists/:room`.                 |
| `config.cors`            | `false`                  | Legacy room-index gate; CORS headers stay permissive. |
| `config.defaultRoom`     | `""`                     | Redirect `/` to this room.                            |
| `config.expire`          | `""`                     | Seconds before inactive rooms are pruned.             |
| `config.rateLimit`       | `""`                     | Optional in-Worker per-IP limit (`1` = 10 req/s).     |
| `config.trustCfConnectingIp` | `false` | Key the per-IP limits on `CF-Connecting-IP` (when Cloudflare fronts the ingress). |
| `config.auth.enabled` | `false` | Enable passkey accounts and private rooms. |
| `config.auth.rpId` | `""` | WebAuthn RP domain; required when auth is enabled. |
| `config.auth.rpName` | `"EtherCalc"` | Display name shown by passkey clients. |
| `config.auth.origin` | `""` | Exact public HTTPS origin; required when auth is enabled. |
| `secrets.key`            | `""`                     | HMAC key for read-only vs. edit auth.                 |
| `secrets.migrateToken`   | `""`                     | Gates `PUT /_migrate/seed/:room`.                     |
| `ingress.enabled`        | `false`                  | Create an Ingress resource.                           |

## Security notes

EtherCalc preserves anonymous collaboration: anyone who knows a room URL
can read and edit unless you set `secrets.key`. For internet-facing
Ingress deployments, set a key or make sure the ingress is intentionally
public, and add rate limiting at the ingress controller. For nginx
ingress, start with annotations such as:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/limit-rps: "10"
    nginx.ingress.kubernetes.io/limit-connections: "20"
```

Leave `config.disableRoomIndex=true` unless you deliberately want public
room enumeration. For public scratch deployments, consider setting
`config.expire`, for example `2592000` for a 30-day inactivity TTL.
Optionally set `config.rateLimit=1` for an extra in-Worker cap when
ingress rate limits are already in place. The Worker's per-IP limits take
the client's address from the last `X-Forwarded-For` hop, so the ingress
has to write it there; if all traffic reaches the ingress through
Cloudflare, set `config.trustCfConnectingIp=true` instead.
TLS should be terminated by your Ingress or load balancer.

Passkeys require an exact, externally visible WebAuthn trust anchor. Enable
all fields together; the chart refuses an incomplete configuration:

```bash
helm upgrade --install my-ethercalc ./helm \
  --set config.auth.enabled=true \
  --set config.auth.rpId=sheets.example.com \
  --set config.auth.rpName='Example Sheets' \
  --set config.auth.origin=https://sheets.example.com
```

## Upgrading

```bash
helm upgrade my-ethercalc ./helm
```

The PVC is annotated `helm.sh/resource-policy: keep`, so data survives
`helm uninstall`. To delete data explicitly:

```bash
kubectl delete pvc <release-name>
```
