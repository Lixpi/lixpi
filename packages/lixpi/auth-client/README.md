# Auth Client

`BrowserClaudeHandoff` reserves a tab on the user's click, removes its opener, and posts the current Lixpi bearer and launch mode to the configured HTTPS loopback API. Workspace session mode opens the API's terminal URL. Settings sign-in mode polls the API for Claude's authorization URL and opens the verified Claude approval page. The client also reads the current Claude Code account state through an authenticated request. The terminal ticket stays in memory until the user explicitly opens the fallback or the ticket expires. Account changes or navigation cancel an in-flight launch. The `DesktopClaudeHandoff` export uses this browser flow for existing portal compositions.

The Codex account client reads connection status, starts a device sign-in, polls the pending request, and cancels it through the authenticated Settings API. Only the OpenAI verification page and temporary device code reach the browser. The client distinguishes a missing sign-in request, an HTTP 507 when the runner runs out of disk space, and a temporary network or gateway failure. Settings reads the account when Preferences opens or when a sign-in request ends with an uncertain outcome.

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

`@lixpi/auth-client` contains browser authentication and current-user loading for Lixpi web clients. Each client instance owns its Auth0 or LocalAuth0 adapter, auth and user Nano Stores, authenticated session, and `user.get` request flow.

The package does not start a browser application, connect to NATS, or mount UI automatically. A service composition root maps its transport-neutral auth session into its own connection dependency, then injects that dependency into `@lixpi/web-client-service-factory`. Its optional `AuthenticationFailure` view displays a branded UI-kit page with one Sign in button. Consumers import `@lixpi/ui-kit/styles/auth-panel` once at their application root. The button starts the configured Auth0 or LocalAuth0 flow without checking whether an email or account exists. Auth0 controls who can sign in. A standalone API creates an app account and personal organization after a verified first sign-in. Deployments with hosted account admission use their configured registration flow.

The Web UI passes `{ variant: 'workspace', mountIllustration: mountSignInCanvas }` as the second argument to `AuthenticationFailure`. The transparent canvas loads when the left column becomes visible. Sign-in works independently of the illustration. Omit the second argument to use the default panel with its footer and logo caption.

`AuthenticationFailure.show(target, true)` displays a generic retry message after a known failure. A normal signed-out visit has no error message, and neither view exposes provider diagnostics or account status. Failed button redirects also leave this generic retry available. When the authenticated current-user reply reports an account setup conflict, the workspace and portal ask the user to contact their server administrator. `initializeSession()` returns `null` when no token is available and propagates callback errors, allowing the composition to distinguish signed-out visits from rejected callbacks.

`initializeSession()` returns `userId` from the access token's subject alongside the token and refresh functions. This decoded value selects a client routing namespace; it is not an authorization decision. The NATS auth callout and application responders verify the token independently.

The configured `redirectUri` also defines the application's canonical origin. `initializeSession()`, `init()` and `login()` replace a different origin before initializing the SDK or consuming a session handoff. This makes direct visits to local HTTP ports safe when callbacks use Caddy HTTPS: the SDK's transaction, state and PKCE verifier are created on the same origin that receives the callback. Ordinary paths, queries, fragments and handoff hints survive the move. Callback parameters from a different origin are discarded rather than forwarded. The auth store stays loading and redirecting during navigation so consumers retain their loading layer. Disabled authentication does not redirect.

Standard Auth0 tenant hostnames (`auth0.com` and its subdomains) use the application's sign-in page. A signed-out visit or return from logout waits for Sign in. Token acquisition asks the SDK to use its cached access or refresh token even when the ID token or remembered-session cookie has expired. Standard tenants disable iframe fallback, so an empty origin does not wait for third-party cookie access. Custom Auth0 hostnames use silent session acquisition followed, when necessary, by hosted login. The auth store's `isRedirecting` flag lets the application keep its loading view during that handoff instead of flashing another sign-in form.

An application can provide an asynchronous `auth.sessionCache` to persist authentication outside browser storage. The macOS app uses this option for the Auth0 SDK session cache or the LocalAuth0 access token. The cache separates sessions by provider mode, domain, client ID and audience. OAuth transactions and return paths stay in session storage, and logout or rejected access clears the persisted session. Browser clients use their existing origin storage when no cache is configured.

Applications with public pages can set `auth.requireExplicitLogin` to make a custom Auth0 domain wait for Sign in. Silent token acquisition can still use the SDK cache or its refresh token. Logout returns to the configured URL.

LocalAuth0 uses the same application sign-in page. Startup discards an expired cached token, and a signed-out visit or logout waits for the shared Sign in button to open LocalAuth0's `/authorize` endpoint. Sign in stores the current path and query in session storage under a random `state`, and the callback restores that page once its token arrives, so a user who signed in from a workspace lands back in it. A callback with an unknown state, or a stored path that isn't on this origin, stays on the callback page. Silent refresh requires an existing cached session and runs in a hidden frame with a 10-second limit, because a browser can cancel that frame without firing any event: WebKit does so for the plain-HTTP LocalAuth0 frame inside an HTTPS page. LocalAuth0 returns the token to the application's callback URL, so the frame loads the application itself. The frame is named `SILENT_REFRESH_FRAME_NAME`, and the copy of the application inside it leaves the token in its URL for the parent page to read and goes no further. Failed or timed-out refresh or rejected access clears that session and returns the application to sign-in without starting another authorization attempt.

Application navigation uses `authClient.createSessionHandoffUrl(configuredDestination)`. Its `auth=continue` marker and randomly salted account hash carry no credentials and grant no access. `initializeSession()` consumes both parameters once and reuses the destination's SDK session only when its subject matches the account hint. A different, absent or unidentifiable session starts a normal SDK authorization transaction. When replacing an account, the client clears only its local cache, preserving Auth0's SSO session. The request does not force fresh credentials. Callback processing and same-origin return-path validation remain unchanged; a callback carrying the marker cannot start another handoff. Profile, onboarding and return-to-workspace links use this contract. Auth0 can still require its own confirmation for localhost callbacks even with consent skipping enabled; see [Auth0's consent rules](https://auth0.com/docs/get-started/applications/third-party-applications/user-consent-and-third-party-applications).

Custom-domain logout creates a fresh login transaction through the SDK and uses its authorization URL as the logout destination. Auth0 clears its session and proceeds directly to hosted sign-in, without returning through the application. The SDK retains state, nonce and PKCE, and the next account starts at `/`. The Auth0 application's Allowed Logout URLs must include `https://<custom-domain>/authorize` before this client is released. Auth0's [logout URL validation](https://auth0.com/docs/authenticate/login/logout/redirect-users-after-logout) ignores the query string, so this exact path admits SDK-generated transactions without a wildcard.

NATS rejects a connection the same way when the service that checks access is briefly unavailable, such as while the API restarts after a code change. `AccessRecovery` therefore retries rejections with the cached token, which is still good in that case. If rejections last longer than `UNCACHED_TOKEN_AFTER_MS` (5 seconds), it fetches one uncached token, which covers a token whose signing keys changed. Rejections keep being retried for `ACCESS_RETRY_WINDOW_MS` (60 seconds), and both limits start over after every successful connection. A rejection that outlasts it, a token that can no longer be obtained, or explicit `ACCOUNT_ADMISSION_DENIED` clears the auth and user stores immediately, prevents late token/user replies from restoring the session, and waits for application teardown. It clears the Auth0 SDK cache, then returns standard tenants to application sign-in or starts fresh hosted login for custom domains. The main app and user portal install this handler; a server denial never selects a redirect URL from a reply. Failed current-user loading rejects application startup.

Auth0 callback state, code and errors are handled by the SDK and removed from the URL even on denial. A successful callback may restore only a validated path in the same application origin. For custom domains, a session-storage guard permits one automatic authorization redirect; it resets only after successful current-user loading, explicit logout, or an explicit sign-in attempt. A denied or repeatedly inadmissible callback returns to the sign-in page. Storage failure also stops automatic retries. The Sign in button calls `login(true)` through the SDK, preserving state, nonce and PKCE handling.

```typescript
import { createAuthClient } from '@lixpi/auth-client'

const authClient = createAuthClient({
    auth: {
        audience,
        clientId,
        domain,
        logoutReturnTo,
        redirectUri,
    },
})

const session = await authClient.initializeSession()
await authClient.loadCurrentUser({ requestClient })

authClient.authStore.subscribe(renderIdentity)
authClient.userStore.subscribe(renderCurrentUser)
```

`features.auth` and `features.currentUser` default to `true`. Disable either operation in the auth-client configuration when a browser application does not use it. When `features.auth` is `false`, omit the `auth` configuration entirely.

The current-user service updates account preferences through `user.preferences.update`. Agent launch and recovery updates include a base revision. A failed revision check requires a fresh read before saving. The preferences view requests enrolled runner profiles and model capability tiers through `user.get`. Model profiles have their own methods: `listModelProfiles()` reads a page and accepts the returned cursor for the next one, `getModelProfile()` reads one profile, and `createModelProfile()`, `updateModelProfile()`, `deleteModelProfile()` and `setDefaultModelProfile()` change them. Updates and deletions pass the profile revision they were loaded at, and a default change passes the default pointer's revision. A reply that arrives after the signed-in account changed is discarded. Known profile errors such as `ACCOUNT_MODEL_PROFILE_STALE` reach the caller unchanged and anything else becomes `ACCOUNT_MODEL_PROFILE_REQUEST_FAILED`. `CurrentUserRefresh` refreshes an already loaded account on browser focus or transport reconnection, preserving signed-in data through transient failures and discarding a stale reply after a store reset or intervening update.

Read [Using the Auth Client](documentation/USING-AUTH-CLIENT.md) for the runtime contract, stores, and feature injection.

Run its tests and quality checks through the repository Docker runners:

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared auth-client
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-quality-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-quality-runner shared auth-client validate
```
