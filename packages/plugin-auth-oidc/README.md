# `@cordisx/plugin-auth-oidc`

Standalone Generic OpenID Connect / SSO authentication provider plugin for CordisX Web Manager, implementing `cordisx.auth-provider/v1`.

## Features

- Standard `.well-known/openid-configuration` discovery with short TTL caching and strict HTTPS / loopback validation.
- Compatible with Okta, Auth0, Keycloak, Authentik, Authelia, Cloudflare Access, and any compliant OIDC Identity Provider.
- Enforces PKCE S256 and CSRF `state` cookies (with instance-scoped `cookieSuffix` isolation).
- Supports customizable login button `displayName`, configurable `scopes` (default `openid profile email`), and server-side `clientSecretEnv` (`OIDC_CLIENT_SECRET` by default).
