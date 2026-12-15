# Security hardening rollout

This PR is a first security pass. It is not a penetration-test certification.

- Hosted API now requires a strong JWT signing secret and a database URL.
  Verify production secret strength and DATABASE_URL in the deployment secret
  store before merging. Never print credentials; do not rotate blindly, because
  existing sessions would be invalidated. Remove weak legacy signing keys.
- API provider PATCH is deliberately disabled pending encrypted credential
  persistence. Existing environment-configured generation stays supported.
  Connectivity tests only use the operator-configured HTTPS endpoint, do not
  follow redirects, and suppress upstream error bodies. Operators must vet
  configured hosts and restrict outbound access. This is not a general DNS
  rebinding defense.
- Durable exam results use database-backed authorization when the managed
  database is present. Public routes have bounded per-instance throttles and
  CSV export neutralizes formulas. Share capabilities and query strings are
  redacted from request logging. Review reverse-proxy and Vercel logs separately.
- Stripe webhook JSON is captured before parsing in a route-scoped parser.
  Payment gateway status reconciliation, strict gateway/merchant binding and
  full live integration tests are still required.
- Backend CI adds production dependency audit and focused security tests.
  Existing OpenAPI breaking-check failures remain visible.

Remaining before production serverless cutover: shared distributed rate-limit
storage, separate guest-attempt credentials, atomic attempt save/submit,
full multi-tenant authorization regression matrix, secure provider configuration
storage, MFA for Superadmin, history-wide secret scan, private durable file
storage and live test coverage. Do not move production traffic until validated.
