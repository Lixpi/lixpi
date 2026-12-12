# @lixpi/usage-reporter

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

Provider request authorization, upper-bound usage estimates, measured provider usage, and helpers for inference-provider tariff metadata.

Usage reporting defaults to disabled in every deployment. The API uses its configured providers directly in this mode. Set `METRICS_ENABLED=true` to require authorization from the NATS usage responder before submitting a provider request. The client requires a valid authorization ID to proceed and returns `authorization_unavailable` when the responder cannot supply a decision. It preserves the distinct `request_denied` and `invalid_request` reasons. Transport diagnostics record the error type without logging request credentials.

A deployment using LocalAuth0 may enable usage reporting with a responder policy that records usage for its verified fixture account. The deployment configures the policy on the responder. See [request authorization](documentation/REQUEST-AUTHORIZATION.md).

The API supplies a durable outbox for usage and request completion. `completeRequest()` identifies the measurements that must be recorded before the responder can acknowledge completion. The [port documentation](documentation/METERING-PORT.md) covers delivery, unresolved calls and coordinated rollout.

`UsageReporter` produces `TextProviderUsage`, `ImageProviderUsage`, and `VideoProviderUsage`. It preserves provider request identity and measured dimensions. It performs no monetary arithmetic.

| Page | Contract |
|------|----------|
| [Request authorization](documentation/REQUEST-AUTHORIZATION.md) | Upper-bound estimation, modality selection, and denial behavior |
| [Recorded provider usage](documentation/RECORDED-PROVIDER-USAGE.md) | Measurement, identity, dimensions, and acknowledgements |
| [Provider usage port](documentation/METERING-PORT.md) | NATS subjects, options, and paired release requirements |
| [Provider tariffs](documentation/PRICING-PER-ENDPOINT.md) | Catalog endpoint selection and browser-safe model projection |
| [Video token accounting](documentation/SEEDANCE-VIDEO-TOKENS.md) | Vendor token estimation and provisional frame dimensions |

The API's graph adapter is `services/api/src/llm/usage/provider-usage-estimate.ts`. The shared estimator accepts `ProviderUsageEstimateInput`, so callers supply measured prompt tokens without importing graph state.

When `CODING_AGENTS_TEST_EXECUTION_MODE` in `env.lixpi` permits tests, use the shared TypeScript runner's `usage-reporter` target.
