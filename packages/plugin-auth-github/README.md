# `@cordisx/plugin-auth-github`

Standalone GitHub OAuth2 authentication provider plugin for CordisX Web Manager, implementing `cordisx.auth-provider/v1`.

## Features

- Standard GitHub OAuth2 + PKCE S256 + CSRF `state` cookie (with instance-scoped `cookieSuffix` isolation).
- Supports GitHub.com and self-hosted GitHub Enterprise Server via `enterpriseOrigin`.
- Optional `allowedOrgs` allowlist enforced server-side via `/user/orgs`.
- Reads `clientSecret` strictly from server-side environment variables (`GITHUB_OAUTH_CLIENT_SECRET` by default) and never echoes secrets to browsers.
- Maps stable numeric GitHub user ID (`subject: String(user.id)`), display name, avatar URL, and verified email fallback (`/user/emails`).
