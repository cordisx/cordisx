# `@cordisx/plugin-auth-google`

Standalone Google OAuth2 / OpenID Connect authentication provider plugin for CordisX Web Manager, implementing `cordisx.auth-provider/v1`.

## Features

- Standard Google OAuth2 / OIDC (`accounts.google.com`, `oauth2.googleapis.com`, `openidconnect.googleapis.com`) with PKCE S256 and CSRF `state` cookie (including instance-scoped `cookieSuffix` isolation).
- Optional Google Workspace domain restriction via `hostedDomain` (`hd` query param + server-side userinfo verification).
- Reads `clientSecret` strictly from server-side environment variables (`GOOGLE_OAUTH_CLIENT_SECRET` by default) and never exposes secrets to browsers.
- Maps stable Google `sub`, `name` / `email`, and `picture`.
