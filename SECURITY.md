# Security Policy

This document covers the security model, supported versions, reporting process, and deployment hardening guidance for **News Feeder Bot v3.19.0+**.

---

## Supported Versions

Only the latest release line receives security fixes. Older releases are unsupported and may contain known vulnerabilities.

| Version | Supported |
|---|---|
| `3.19.x` | :white_check_mark: |
| `< 3.19` | :x: |

Runtime requirement: **Node.js >= 22.13.0** (built-in `node:sqlite` is unflagged from that version).

---

## Reporting a Vulnerability

**Please do not open a public GitHub issue, discussion, or pull request for security problems.**

Use GitHub's private vulnerability reporting:

**https://github.com/cyberlog69/news-feeder-bot/security/advisories/new**

If that link is unavailable, open the repository's **Security** tab and choose **Report a vulnerability**.

Please include:

- A clear description of the issue and its impact.
- The affected version/commit and deployment type (Docker, Podman, Fly.io, GCP VM, etc.).
- Reproduction steps or a minimal proof of concept.
- Relevant logs or configuration with **all secrets, tokens, phone numbers, chat IDs, and webhook URLs redacted**.
- Whether the issue requires authentication, local access, or user interaction.

### Response targets

| Stage | Target |
|---|---|
| Acknowledgement | 3 business days |
| Initial triage | 7 business days |
| Fix / mitigation for critical or high severity | 30 days |
| Coordinated disclosure | Within 90 days of the report |

These are good-faith targets, not a warranty. We will keep you informed if a fix takes longer.

### Disclosure

We follow coordinated disclosure. Please give us a reasonable window to ship a fix before publishing details. With your permission, we will credit you in the release notes or GitHub Security Advisory.

Do not access, modify, or exfiltrate data that is not yours, and do not run denial-of-service or resource-exhaustion tests against production deployments.

---

## Security Model (v3.19.0)

### Authentication and authorization

- **User accounts:** dashboard users are stored in SQLite with a username, email, role, active flag, and scrypt password hash. Passwords are never stored or logged in plaintext. Five failed attempts lock an account for 15 minutes. Roles are re-read from the database on every request, so disabling a user or changing a role takes effect immediately. The last active administrator cannot be demoted, disabled, or deleted.
- **Legacy tokens:** `ADMIN_TOKEN`, `ANALYST_TOKEN`, and `AUDITOR_TOKEN` remain supported for API clients and bootstrap/recovery. They are not required for human login once users exist.
- **Dashboard login** accepts username/email + password, or a legacy token. A successful login issues a short-lived (12-hour) HMAC-signed `HttpOnly`, `SameSite=Strict` cookie, marked `Secure` and prefixed `__Host-` when `NODE_ENV=production`.
- **Role hierarchy:** `admin` > `analyst` > `auditor`.
  - `admin`: full access, including `/trigger`, source management, subscriptions, DB backup, SIEM push, and threat sync.
  - `analyst`: console, read APIs, watchlist and source management.
  - `auditor`: read-only audit log, subscriptions, metrics, and console.
- **Fail-closed behavior:** when no token is configured in production, admin routes return `401` and the dashboard redirects to a login page that explains authentication is not configured. Development without tokens stays open for local use.
- **Protected surface:** `/` and all `/api/*` routes require a session or bearer token in production, except explicitly public endpoints: `/health`, `/api/podcast/latest`, `/api/podcast/audio*`, `/api/stix/bundle`, `/api/misp/events`, the syndication feeds, and TAXII 2.1. Podcast generation is admin-only (`POST /api/podcast/generate`) and scheduled by cron, so public requests cannot trigger TTS or paid provider calls.
- **Rate limiting:** per-IP sliding window on all routes except `/health`, with a bounded IP map. Set `TRUST_PROXY=true` only when the bot is behind a trusted reverse proxy so `X-Forwarded-For` is honoured safely.
- **Session key:** `SESSION_SECRET` should be a distinct random value. If unset, the admin token is used as the signing key, so rotating the token invalidates all sessions.
- **Caching:** dashboard, login, metrics, and `/api/*` responses are sent with `Cache-Control: no-store` to avoid leaking authenticated data through shared caches.
- **Input validation:** exposed-IP report filters accept only strict month/country codes; export filenames cannot be used for header injection. Public threat-map data is empty unless `DEMO_MODE=true`; the dashboard contains no hardcoded victim fixtures.

### Network and SSRF protections

- Feed and article URLs must use `http:` or `https:`.
- Private, loopback, link-local, CGNAT, multicast, IPv6 ULA/link-local, and documentation ranges are blocked.
- Hostnames are resolved before fetching; a hostname resolving to a private address is rejected.
- RSS fetches follow redirects **manually**, re-validating every hop.
- Full-text extraction fetches HTML through the same safe redirect handler and passes it to `@extractus/article-extractor` via `extractFromHtml()`, so the extractor performs no network I/O.
- Outbound webhook URLs are validated as public HTTP(S) in production.

### Secrets and logging

- Secrets are read from environment variables only. `.env` is git-ignored and excluded from Docker build contexts.
- Webhook URLs, email addresses, chat IDs, and targets are masked before being written to logs.
- Outbound webhooks are authenticated with an `X-NewsBot-Signature` HMAC-SHA256 header over the raw body. The shared secret is **not** transmitted.
- Dashboard sessions never contain the raw admin token; the cookie carries only a signed role and expiry.

### Data handling

- SQLite stores article history, summaries, threat-intel caches, subscriptions, and runtime state under `data/` (or `NEWSBOT_DATA_DIR`).
- `DEMO_MODE=true` enables sample/fixture threat data. It must never be enabled in production.
- The exposed-IP scanner is experimental and only enriches real addresses supplied via `EXPOSED_IP_SEEDS`, `EXPOSED_IP_SEED_FILE`, or `EXPOSED_IP_SEED_URL`. It does not fabricate indicators.
- Database backups are created locally under `data/backups/`; protect this directory like the database itself.

### Supply chain and CI

- `npm audit` must report zero high/critical vulnerabilities.
- Dependabot and CodeQL run on the repository.
- CI runs the full test suite with external network access disabled, then builds the Docker image. Deployment waits for the test job.
- Tests execute against an isolated temporary data directory and never touch production data.

### Container hardening

The provided Dockerfile:

- Runs as a non-root user (`botuser`).
- Uses a multi-stage build with production dependencies only.
- Excludes `.env`, `.git`, `data/`, and WhatsApp auth directories from the image.
- Sets `no-new-privileges` in the supplied Compose file.

**Chromium caveat:** `whatsapp-web.js` launches Chromium with `--no-sandbox` inside the container. This is required for the current unofficial WhatsApp client and reduces Chromium's own process isolation. Run WhatsApp on a dedicated host, restrict network egress where possible, and prefer Telegram/Discord/Slack for high-assurance deployments.

---

## Deployment Hardening Checklist

- [ ] Set `NODE_ENV=production`.
- [ ] Create an admin user: `npm run users -- add --username admin --email you@example.com --role admin`.
- [ ] Optionally keep a long random `ADMIN_TOKEN` for API clients/bootstrap; set `ANALYST_TOKEN` / `AUDITOR_TOKEN` if needed.
- [ ] Set a distinct `SESSION_SECRET`.
- [ ] Serve the dashboard over **HTTPS** (secure cookies will not work over plain HTTP).
- [ ] Set `PUBLIC_BASE_URL` and enable `TRUST_PROXY=true` only behind a trusted proxy.
- [ ] Leave `DEMO_MODE=false`.
- [ ] Firewall the host; expose only `443` (or `3000` through a reverse proxy), not internal database/ports.
- [ ] Restrict `/metrics`, `/api/*`, and `/` to trusted networks or add SSO/reverse-proxy auth for multi-user access.
- [ ] Rotate admin tokens periodically; changing `SESSION_SECRET` invalidates all sessions.
- [ ] Protect `data/` and `data/backups/` with least-privilege filesystem permissions.
- [ ] Pin the container image digest for reproducible deploys.
- [ ] Monitor audit logs (`data/logs/audit-*.log`) and authentication failures.
- [ ] Keep Node.js and npm dependencies patched.

---

## Known Limitations and Risk Acceptance

- **WhatsApp Web is unofficial.** Account bans, session expiry, and Chromium sandbox limitations are inherent risks of `whatsapp-web.js`.
- **Third-party AI/TTS providers** receive article text or summaries when enabled. Review their data-handling terms before sending sensitive content.
- **Prompt injection is mitigated, not eliminated.** Article content is treated as untrusted data in summarization/RAG prompts, but a malicious feed can still influence model output.
- **Google TTS is an unofficial endpoint.** Use `TTS_PROVIDER=openai` or `elevenlabs` for a supported API, or `none` to disable audio.
- **Exposed-IP scanning is experimental** and depends on operator-supplied seed addresses.
- **Dashboard authentication supports local accounts**, but there is no self-service password reset or email delivery. Admins reset passwords from the Users panel or CLI. For multi-user or internet-facing deployments, place the console behind an identity-aware proxy (Google IAP, Cloudflare Access, oauth2-proxy, etc.) and consider SSO/MFA.
- Public endpoints such as `/health`, syndication feeds, TAXII, STIX, and podcast audio are intentionally unauthenticated. Do not put sensitive data in them.
- **Set `PUBLIC_BASE_URL`.** Without it, public feed/alert links are derived from the request `Host` header. The value is validated but can still be spoofed by a direct client; a fixed public URL avoids host-header poisoning.
- **DNS-rebinding window:** feed URLs are validated by resolving DNS before fetch, but Node's fetch resolves the hostname again when connecting. A hostile DNS server could theoretically change the answer between checks. Egress filtering is the mitigation.

---

## Out of Scope

The following are generally not treated as vulnerabilities in this project:

- Social engineering, phishing, or physical attacks.
- Denial-of-service or volumetric attacks.
- Issues in third-party services, upstream dependencies, WhatsApp Web, or unofficial TTS endpoints without a concrete impact on this project.
- Missing security headers or open development endpoints when `NODE_ENV` is not `production`.
- Self-XSS or attacks requiring the victim to paste code into their own console.
- Reports against unsupported versions.

---

## Safe Harbor

We support good-faith security research. If you act in good faith, avoid privacy violations, data destruction, and service disruption, and report findings privately, we will not pursue legal action or report you to law enforcement. If a third party is impacted, we may coordinate with them before accepting a report.

---

## Security Updates

Security fixes are published as GitHub releases and, where appropriate, GitHub Security Advisories. Watch the repository releases or enable security alerts to stay informed.
