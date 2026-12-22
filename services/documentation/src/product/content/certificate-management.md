# Certificate management

A hosted workspace uses separate TLS connections for the application and its messages. The browser downloads the application from CloudFront over HTTPS, then opens a secure WebSocket directly to a NATS broker. **Each endpoint presents its own certificate.** A working web page can still fail to connect to NATS if a broker serves an expired certificate.

Lixpi embeds Caddy in a Go program called `lixpi-caddy`. In AWS it runs as a scheduled certificate manager. In local development it also supplies a private certificate authority and runs the HTTPS gateway. The broker itself handles WebSocket traffic in both environments.

| Connection | Who presents the certificate | Where it comes from |
| --- | --- | --- |
| Hosted workspace and account portal | CloudFront | Pulumi configures a DNS-validated AWS Certificate Manager certificate for both distributions. |
| Hosted NATS WebSocket | The accepting broker on port 443 | The Caddy job obtains a public certificate for `nats.<domain>` and publishes it to Secrets Manager. |
| Local workspace, portal, API and LocalAuth0 | The Caddy HTTPS gateway | The gateway issues short-lived certificates with the checkout's local authority. |
| Local NATS WebSocket | The broker behind `wss://localhost:9222` | The initialization job exports a separate certificate and key signed by the same local authority. |

## How public renewal works

Pulumi invokes the Caddy Lambda function before starting the first brokers. EventBridge then invokes the function every six hours. A healthy certificate can pass many checks without a new issuance or a new version of its secret.

```lixpi-canvas
{
  "title": "Who issues and serves the broker certificate",
  "description": "Pulumi starts the first check. EventBridge repeats it every six hours. When renewal is due, Caddy proves control of the name through DNS. The public authority returns the signed chain. The private key stays with Lixpi.",
  "nodes": [
    {
      "id": "issuer",
      "title": "Caddy",
      "summary": "Check on deploy and **every six hours**. Renew when due.",
      "detail": "Deployment triggers the first run. EventBridge invokes the same function every six hours.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_aws-lambda_64",
      "service": { "provider": "AWS Lambda" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "state",
      "title": "Caddy state",
      "summary": "Keep **ACME account keys** and renewal history between runs.",
      "detail": "The function restores caddy-state.tar.gz in a fresh directory and saves progress before publishing a new serving pair.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-simple-storage-service_64",
      "service": { "provider": "AWS · S3" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "dns",
      "title": "DNS challenge",
      "summary": "Serve the temporary **TXT record** Caddy writes for the name.",
      "detail": "The ACME issuer checks the temporary DNS record. The function needs no public web listener.",
      "shapeId": "cloud/aws/architecture-service-icons/networking-content-delivery/arch_amazon-route-53_64",
      "service": { "provider": "AWS · Route 53" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "ca",
      "title": "Certificate authority",
      "summary": "Check the DNS proof and issue the **signed chain** to Caddy.",
      "detail": "The authority signs the certificate request. The private key never comes from DNS or the authority.",
      "service": { "provider": "ACME" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "pair",
      "title": "Serving certificate",
      "summary": "Publish a changed **chain and key** after validation and state save.",
      "detail": "The publisher compares the pair with the current secret and skips an unchanged value.",
      "shapeId": "cloud/aws/architecture-service-icons/security-identity-compliance/arch_aws-secrets-manager_64",
      "service": { "provider": "AWS · Secrets Manager" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "adapter",
      "title": "Deployment adapter",
      "summary": "Poll the secret and switch both files as **one version**.",
      "detail": "The deployment adapter stages a version directory and switches the pointer that the broker reads.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": { "provider": "Broker task on EC2" },
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "broker",
      "title": "WebSocket listener",
      "summary": "Swap the pair for **new handshakes** and verify the live fingerprint.",
      "detail": "The broker validates the files and checks what its TLS listener actually serves. Existing sessions remain connected.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS broker" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "client",
      "title": "Web workspace",
      "summary": "Verify the broker certificate on **each new connection**.",
      "detail": "A new handshake uses the installed pair. Existing WebSockets can remain open through rotation.",
      "service": { "provider": "Browser · WSS" },
      "icon": "lixpi",
      "grid": { "column": 2, "row": 2 }
    }
  ],
  "edges": [
    { "source": "state", "target": "issuer", "kind": "forward", "label": "Load / save", "bidirectional": true },
    { "source": "issuer", "target": "dns", "kind": "forward", "label": "TXT record" },
    { "source": "issuer", "target": "ca", "kind": "forward", "label": "Order / cert", "bidirectional": true },
    { "source": "ca", "target": "dns", "kind": "forward", "label": "DNS lookup", "bidirectional": true },
    { "source": "issuer", "target": "pair", "kind": "forward", "label": "Validated pair" },
    { "source": "pair", "target": "adapter", "kind": "forward", "label": "Chain + key" },
    { "source": "adapter", "target": "broker", "kind": "forward", "label": "PEM files" },
    { "source": "broker", "target": "client", "kind": "forward", "label": "Handshake", "bidirectional": true }
  ],
  "columns": [["state", "pair", "adapter"], ["issuer", "broker"], ["dns", "ca", "client"]]
}
```

### How a short-lived job remembers its certificates

An ACME account identifies the client that requests public certificates. Caddy also needs its private keys, certificate chains and the certificate authority's renewal instructions. Lixpi stores that state in `caddy-state.tar.gz` in a private, encrypted, versioned S3 bucket. Lambda reserves concurrency of one so two jobs cannot overwrite each other's progress.

Each invocation restores the archive into a fresh directory. A missing object permits first issuance. If the job cannot read the archive, it stops. Check S3 access and connectivity first. If the archive itself is corrupt, restore a known-good S3 version and rerun maintenance. Deleting the object to force a new issuance would discard the account state and renewal history.

### When Caddy contacts the certificate authority

The maintenance job checks the chain, hostname, validity period and matching private key. A certificate in the final third of its lifetime needs attention. The authority can also supply an earlier renewal or retry time through ACME Renewal Information. If either time falls within the next minute or has already passed, Lixpi starts maintenance. A retry can refresh that metadata without replacing the certificate.

When issuance is due, Caddy uses the **DNS-01 challenge**. It writes a temporary record in the configured Route 53 zone. The certificate authority checks that record to confirm control of the name. This lets the Lambda obtain a certificate without accepting public HTTP traffic or taking a broker offline.

The Go service stops Caddy before taking a snapshot of its state. Even an unsuccessful attempt may have created an account or received useful renewal information, so it tries to preserve that progress. If issuance or persistence fails, the job stops before publishing. Otherwise it validates the result and updates the serving secret only when the chain or key changed.

## How a broker changes certificates while serving traffic

The deployment adapter in each broker task polls Secrets Manager once a minute. When the pair changes, the adapter writes both files into a new directory and switches the shared volume's active link to that complete version. Each broker reads the volume independently. Only the issuing function needs the ACME account archive.

1. At startup, the broker requires a valid pair before opening the listener. By default it rechecks the files every minute and requires at least 24 hours of remaining validity. It verifies the key match, hostname and chain.
2. For a changed pair, the broker stages its own copy and atomically switches the active version. Its TLS `GetCertificate` callback returns the new certificate on the next handshake. Existing WebSockets stay connected.
3. The broker opens a TLS connection to its listener and compares the served fingerprint with the expected one. If installation or verification fails, it attempts to switch back to the previous pair.

The public certificate covers the WebSocket listener. The hosted configuration uses plain NATS TCP on the private client listener at port 4222 and on the broker routes at port 6222. Those connections do not inherit WebSocket TLS. [Authentication and permissions](./authentication-and-permissions.md) explains how the broker identifies callers and limits their messages.

## Local development with one trusted authority

**Initialize infrastructure** in `./run.sh` runs the one-time certificate utility when the checkout has no authority. Caddy creates its local certificate authority and exports `ca.crt`, `localhost.crt` and `localhost.key` to the `caddy-certs` volume. The job exits. The application stack expects those files to exist. The gateway refuses to create another authority if the shared root is missing.

Two services use that authority differently.

- **NATS** mounts the exported files read-only. The local issuer gives the broker an 800-day localhost certificate. The broker loads the trusted root at startup and watches for changes to the serving pair.
- **The HTTPS gateway** runs `serve-local` continuously. It keeps its own 12-hour certificates under `/certificates/https` and renews them automatically. On localhost it accepts workspace requests on port 3443, Profile on 3444, the API on 3445 and LocalAuth0 on 3446. Each route forwards to a fixed Docker upstream.

A browser must trust the public root in `ca.crt` for both HTTPS and the secure WebSocket. The setup action can install that root using **Install certificate**. The desktop app handles the checkout's root itself. Only the public root belongs in the client's trust store.

By default initialization keeps the existing authority. **Regenerate certificate** clears the volume and creates a new one. After regeneration, update the root trusted by local clients and restart the gateway and brokers so they load the same authority. Replacing a serving certificate under the existing root does not require that trust change.

## Finding a failed rotation

A successful Lambda invocation tells you the maintenance job finished. To find out whether a client sees the new certificate, compare the certificate fingerprint at each stage, from the secret to the broker's TLS listener.

**Check the delivered files before restarting a broker.** A broker that rejects a replacement can keep serving its installed certificate until expiry. A restart requires a valid pair on disk and can turn a failed refresh into an outage. Check `certificateRefreshHealthy` and `certificateValidBeyondSevenDays` on that broker's `/metrics` endpoint.

| Symptom | What to inspect |
| --- | --- |
| Renewal stops or the public certificate is near expiry | Check the Lambda errors, the last successful maintenance metric, the S3 restore and the Route 53 challenge. CloudWatch alarms cover two missed six-hour success periods and less than seven days of validity. |
| The secret changed but a broker serves an older certificate | Compare the secret with the adapter's delivered files, the broker's refresh status and the fingerprint on the listener. Each broker reports its own health. |
| Local HTTPS works but the WebSocket fails | Check the exported localhost pair, the broker's loaded root and the browser's trust in that same root. The gateway has a separate certificate cache. |
