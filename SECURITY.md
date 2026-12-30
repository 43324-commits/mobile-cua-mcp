# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Scope

Please privately report vulnerabilities involving:

- Taint boundary leaks between `--role=perception` and `--role=control`
- Lease fencing-token bypasses or race conditions in the Device Broker
- Fail-closed bypasses in lockscreen/foreground detection, app denylists, or 9-field Decision Gate approval binding
- Loopback restriction bypasses on `MOBILE_CUA_GATE_WEBHOOK_URL` or broker HTTP endpoints

## Reporting a Vulnerability

Please use GitHub **Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability`) rather than opening a public issue.
