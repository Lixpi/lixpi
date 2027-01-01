# Web UI User Portal

The [version registry](../../dev-tools/versions-registry/README.md) supplies Node.js, pnpm, and package versions. Edit the central values and synchronize the native declarations before rebuilding this image.

`web-ui-user-portal` is the account-management SPA served from `user-portal.<domain>`. It uses authentication and user state from `@lixpi/auth-client`, the shared browser runtime and routing from `@lixpi/web-client-service-factory`, and renders its UI with `@lixpi/ui-kit-gentelella`.

The entry point calls `createUserPortal({ modules: [accountPortalModule], ... })` from `@lixpi/user-portal`. The account module contributes the authenticated Profile (`/`) and Preferences (`/preferences`) views. The shell combines module links in its Settings navigation.

Portal startup displays the shared 100px traveling-outline loading layer before authentication or the NATS connection completes. The profile page uses a lease on the same layer while user information is pending. Success or failure releases the relevant lease, while `isRedirecting()` keeps it visible until Auth0 navigation leaves the page. Application teardown disposes the renderer. The portal uses the Lixpi canvas presentation defaults, including the 600 ms lap, through the shared loading package.

## Account preferences

Appearance selects Lixpi Light, One Dark Pro Mariana, or Follow device. The device option follows the operating system's light or dark mode. Both the workspace and portal use the saved appearance. Open pages reread the account when they regain focus or reconnect to NATS.

Agent behavior selects the workspace context scope and how a message enters a conversation with a run in progress. Each new message takes the sending account's saved preferences, including in an existing conversation. Accepted turns retain their context scope. Appearance and agent behavior save independently through the authenticated account API.

Agent launch and recovery preferences apply to the account, an enrolled runner profile, or a specific participant in a conversation. Open the participant's preferences from the workspace to set an override or authorize a profile to launch a bounded number of helpers or replacement leads for that session. Each preference write checks the saved revision so a stale tab cannot restore a revoked grant. The account preference records the chosen authentication mode. The runner or provider keeps credentials.

Choose **Connect Codex** in Preferences to use your ChatGPT subscription. Open the OpenAI verification page, enter the code shown in Preferences, and approve the connection with the ChatGPT account that owns the plan. Preferences shows the saved connection status for a signed-in account and offers **Connect Codex** again after sign-out. During a brief outage, Preferences keeps checking the same request until the code expires. If the request disappears or ends with an uncertain outcome, Preferences checks the saved connection. If the runner runs out of disk space, free space on the runner and choose **Connect Codex** again for a new code. The enrolled runner stores the account credentials separately from the workspace shell.

The session owner can set the maximum team size and helper nesting depth. Without an explicit limit, launch still requires an authorized profile and an available runner slot. Recovery preferences also control the heartbeat interval and the number of missed heartbeats before recovery checks the execution host.

Choose **Connect Claude Code** in Preferences on the local HTTPS stack to open Claude's approval page in a browser tab. Preferences checks the saved connection when the page opens, when it regains focus, and periodically while sign-in is pending. If Claude gives you a sign-in code, choose **Open Claude Code terminal** in Preferences and paste the code there. The terminal is also available if the approval page cannot open automatically. When Claude Code confirms sign-in, Preferences shows that it is connected. Use **Open Claude Code** in a conversation's participant controls to start an interactive session that reuses the same Lixpi account's Claude profile. Each launch has a private working directory. Anthropic lists the requirements for hosting the original binary with end-user sign-in, including the applicable commercial agreement. [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)

## Module contract

`UserPortalModule` declares a stable ID, module API version, routes, navigation groups, and optional initialize/destroy hooks. The host rejects duplicate IDs and normalized route paths before starting routing. Navigation must target a route declared by the same module.

The module context provides the current-user store, authenticated token provider, account-aware `createSessionHandoffUrl`, router, shared loading-layer leases, and the shared NATS request, subscribe, and removable reconnect-listener methods. Modules initialize in composition order. Teardown first destroys the route view and router, then destroys modules in reverse order, and finally disconnects NATS. A failed initializer participates in teardown, and cleanup continues if another module's destroy hook throws.

The account view and its styles live in `packages/lixpi/user-portal`. The public service composes only the account module. Additional build-time compositions supply their own explicit module arrays. Modules own and clean up subscriptions or resources created by their hooks and route views.

The portal uses the same `@lixpi/themes/first-paint` Vite plugin as the workspace. When the web UI and portal run on different hosts, the link carries the appearance preference. The receiving page reads it before rendering and removes it from the URL. The account preference takes over once the profile loads.

The portal shell inherits its body text size and line height from the shared browser foundation. It uses the UI-kit logo and shared application theme roles for its page, sidebar and controls. Profile presents the account name, email and membership date without internal user or organization identifiers. At phone widths, navigation moves above the page. The page fills the space beside the sidebar with consistent horizontal padding. Feature modules own their inner content widths and layout.

Standalone views and dialogs can apply `user-portal-controls` to their root to use the same button and form-control styling outside the shell. Module-specific selectors stay with the module.

Hosts can supply `createView(context)` for a standalone authenticated screen such as onboarding. Returning `undefined` selects the standard account layout. The host still initializes modules, loads the current user and tears down the returned view through the shared runtime.

Hosts can supply `workspaceUrl` to add Back to workspace to the layout. The link uses the auth client's session-continuation URL, as does the main app's Profile action. Authentication resumption stays in the shared auth client, and the composition suppresses the sign-in panel while `isRedirecting` is true.

### Model configuration profiles

Account Preferences includes a model profile editor. The shipped profile assigns complexity 1 to Luna, 2 to Terra and Sonnet, 3 to Sol and Opus, and 4 to Astra. Edit those ranges, duplicate a profile, or create a named profile. Each profile can order routing preferences by model, harness or provider. Overlapping classes remain eligible within the task's authorized range. An enrolled custom harness can inherit its underlying model's class or use an explicit mapping.

The account default applies to sessions that follow it. The session owner can switch profiles from the Agents Canvas during execution or return to the account default. Saved changes apply at the next routing decision. Existing permissions, funding and runner availability still determine which eligible worker can run.

## Local development

Run the service through Docker Compose. It is available at `http://localhost:3002` and uses the same local or hosted identity provider configuration as `web-ui`, with its own redirect URI. `VITE_USER_PORTAL_URL` is required in the environment file. The local desktop connection also uses `VITE_API_URL` to authorize the native handoff. `web-ui` reads it and opens this service in a new tab when the user clicks the sidebar avatar.

The identity-provider application must allow the portal origin as a callback URL, logout URL, and web origin. Sharing the Auth0 tenant and application gives the two SPAs single sign-on, while each origin maintains its own browser token cache.

Both SPAs configure their NATS reply inbox from the session user ID. Browser module requests use `portal.module.*.<user-token>.request.>` and events use the corresponding `.event.>` namespace. The API does not register module-specific responders. A module owns its concrete operations and must authorize every request.

For a deployment with an external artifact publisher, set `USER_PORTAL_ARTIFACT_MANAGEMENT=external` in the infrastructure environment. Pulumi owns the bucket, distribution, and DNS; the external pipeline owns builds, uploads, and invalidation. The default `infrastructure` value builds and publishes this account-only composition.

## Tests and quality checks

The application image includes UI-kit authentication presentation and its workspace dependencies. Private portal compositions can show the shared `AuthenticationFailure` panel and its single Sign in action; its styles must be imported once by the composition root.

Use the repository TypeScript test and quality runner containers. The `web-ui-user-portal` domain covers application composition, redirect suppression and sign-in retry. The `shared user-portal` package covers the module catalog, layout, and account view beside their implementations.
