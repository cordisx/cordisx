# `@cordisx/plugin-auth-feishu`

Standalone Feishu / Lark OAuth2 authentication provider plugin for CordisX Web Manager, implementing the public `cordisx.auth-provider/v1` contract.

## Features

- Implements `cordisx.auth-provider/v1` (`getStatus`, `createAuthorizationRequest`, `handleCallback`, `refreshProfile`).
- Reuses configured Feishu / Lark channel app credentials through the Host-provided `hostCtx.resolveChannelAppCredentials(['feishu', 'lark'])` hook without exposing secrets to browser clients.
- Supports explicit App ID + server-side `appSecretEnv` configuration with conditional `SchemaForm` fields (`visibleWhen`).
- Normalizes Feishu `open_id`, `union_id`, `tenant_key`, display name, and avatar URLs (`avatar_url` / `avatar_thumb` / `avatar_middle` / `avatar_big`).

## Installation & Discovery

CordisX automatically discovers `@cordisx/plugin-auth-feishu` via `cordisx.plugin.json` (`kind: "auth-provider"`, `authProvider.contract: "cordisx.auth-provider/v1"`).

You can also install or override it explicitly via `<CORDISX_HOME>/config.json`:

```json
{
  "auth": {
    "providers": {
      "feishu": {
        "enabled": true,
        "useChannelFeishuApp": true
      }
    }
  }
}
```

Or register it programmatically:

```ts
import { registerAuthProvider } from 'cordisx/auth-provider'
import { cordisxAuthProvider } from '@cordisx/plugin-auth-feishu'

registerAuthProvider(cordisxAuthProvider)
```
