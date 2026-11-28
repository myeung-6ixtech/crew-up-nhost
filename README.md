# CrewUp Nhost Backend

Nhost backend for the CrewUp mobile app: Postgres, Hasura GraphQL, Auth, Storage, and serverless Functions.

Schema reference: [`../documentation/sql/`](../documentation/sql/) (MVP tables; `audit_log` deferred).

Architecture reference: [`../documentation/nhost-prd.md`](../documentation/nhost-prd.md).

## Prerequisites

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (required for `nhost up`)
- Node.js 20+
- Nhost CLI (`npm install -D @nhost/cli` in this repo, or `npm i -g @nhost/cli`)

## Quick start

```bash
cd crew-up-nhost
cp .secrets.example .secrets   # if .secrets does not exist yet
npm install
cd functions && npm install && cd ..
nhost up
```

Local endpoints (after `nhost up`):

| Service | URL |
|---|---|
| GraphQL | `https://local.graphql.local.nhost.run/v1/graphql` |
| Auth | `https://local.auth.local.nhost.run/v1` |
| Storage | `https://local.storage.local.nhost.run/v1` |
| Functions | `https://local.functions.local.nhost.run/v1` |
| Dashboard | `https://local.dashboard.local.nhost.run` |

Stop: `nhost down` · Logs: `nhost logs`

## Deploy to Nhost Cloud

The mobile app expects tables like `airlines` and `profiles` in Hasura. A fresh cloud project starts with an **empty** GraphQL schema (`field 'airlines' not found` until you deploy).

### Option A — Hasura admin secret (fastest, no Docker)

1. Open [Nhost Dashboard](https://app.nhost.io) → your project (`tvxoufuvglucgbdftsns`) → **Settings** → **Hasura** → copy **Admin secret**.
2. From this directory:

```bash
cp .env.deploy.example .env.deploy
# Edit .env.deploy — paste HASURA_GRAPHQL_ADMIN_SECRET
npm run deploy:cloud
```

This applies `nhost/migrations/` and `nhost/metadata/` to your cloud project.

If a prior deploy failed partway (e.g. `type "role_type" already exists`), the init migration is **idempotent** — commit the latest `crew-up-nhost` and redeploy; it will skip objects that already exist and create anything missing.

**Verify:** Hasura Console → API → role `user` → `airlines` (query) and `insert_profiles_one` (mutation) exist.

### Option B — Git deployment

Connect this repo to your Nhost project (Dashboard → Settings → Git), then:

```bash
nhost login
nhost link
nhost config apply --yes
nhost deployments new HEAD \
  --ref "$(git rev-parse HEAD)" \
  --message "Deploy CrewUp MVP schema" \
  --user "your-name" \
  --follow
```

**Note:** `nhost list` must show your project subdomain. If not, log in with the Nhost account that owns the project.

### Local dev alternative

Run `nhost up` (requires Docker), then in `crew-up-app/.env`:

```env
EXPO_PUBLIC_NHOST_SUBDOMAIN=local
EXPO_PUBLIC_NHOST_REGION=local
```

Restart Metro after changing `.env`.

## Project layout

```
crew-up-nhost/
├── functions/                 # Serverless TypeScript endpoints
│   ├── _lib/                  # Shared auth + GraphQL helpers
│   ├── roster-parse.ts        # Hasura Action: parseRoster
│   ├── presence-compute.ts    # Event trigger on rosters
│   ├── notification-dispatch.ts
│   ├── moderation-webhook.ts  # Hasura Action: submitReport
│   ├── oauth-wechat.ts        # Stub (501)
│   └── oauth-line.ts          # Stub (501)
└── nhost/
    ├── nhost.toml             # Auth roles, JWT custom claims, services
    ├── emails/<locale>/       # Auth email templates — generated, see "Auth emails"
    ├── migrations/default/    # MVP schema (no audit_log)
    └── metadata/              # Hasura tables, permissions, actions, triggers
```

## Database

Initial migration: `nhost/migrations/default/20260724100000_init_mvp_schema/up.sql`

Includes tables from `documentation/sql/001`–`008` and `010`, plus:

- `auth.roles` entries: `moderator`, `staff_admin`, `service`
- Storage buckets: `avatars`, `rosters`, `verification-docs`

**Excluded:** `audit_log` (deferred).

## Auth roles & JWT claims

Application roles in [`nhost/nhost.toml`](nhost/nhost.toml):

- `user` (default) and `me` — only roles in `[auth.user.roles].allowed` (Nhost auto-grants every role listed there to **all** users)
- `moderator`, `staff_admin` — **do not** add to `allowed`; grant per user via `auth.user_roles` only

```sql
INSERT INTO auth.user_roles (user_id, role) VALUES ('<uuid>', 'staff_admin');
```

Custom JWT claims (requires `auth.users` → `profile` relationship):

- `x-hasura-is-verified` ← `profiles.is_verified` (default `false`)
- `x-hasura-airline-id` ← `profiles.airline_id` (sentinel UUID when unset; used by `same_airline` row permissions on `presence` / `events`)

Nhost Auth resolves claims by querying `user(id: { profile { … } })` on the GraphQL API. Because `auth.users` lives in the `auth` schema, Hasura would otherwise expose it as `auth_users`. [`auth_users.yaml`](nhost/metadata/databases/default/tables/auth_users.yaml) sets `custom_root_fields` so the API exposes `users` / `user` as Auth expects.

Nhost Storage expects `buckets` and `files` root fields (not `storage_buckets` / `storage_files`). See [`storage_buckets.yaml`](nhost/metadata/databases/default/tables/storage_buckets.yaml) and [`storage_files.yaml`](nhost/metadata/databases/default/tables/storage_files.yaml).

Nhost Auth / Dashboard expect standard auth schema GraphQL names — not raw `auth_*` table names:

| Table | GraphQL root / relationship |
|---|---|
| `auth.users` | `users`, `user`, `userProviders`, `roles`, … |
| `auth.user_providers` | `authUserProviders` |
| `auth.providers` | `authProviders` |
| `auth.roles` | `authRoles` |
| `auth.user_roles` | `authUserRoles` |

See [`auth_users.yaml`](nhost/metadata/databases/default/tables/auth_users.yaml), [`auth_user_providers.yaml`](nhost/metadata/databases/default/tables/auth_user_providers.yaml), [`auth_roles.yaml`](nhost/metadata/databases/default/tables/auth_roles.yaml), and [`auth_user_roles.yaml`](nhost/metadata/databases/default/tables/auth_user_roles.yaml). CrewUp adds a `profile` relationship on `users` for JWT custom claims; everything else matches the [Nhost quickstart metadata](https://github.com/nhost/nhost/tree/main/examples/quickstarts/backend/nhost/metadata/databases/default/tables).

[`auth_users.yaml`](nhost/metadata/databases/default/tables/auth_users.yaml) must map `auth.users` columns to **camelCase** GraphQL names (`displayName`, `avatarUrl`, …). Without `column_config`, Nhost Auth fails with `field 'displayName' not found in type: 'users_bool_exp'`. Without the `userProviders` relationship and tracked `auth.user_providers`, the dashboard fails with `field 'userProviders' not found in type: 'users'`. Run `npm run verify:schema` after deploy.

**Config deploy:** `nhost config apply` replaces the entire cloud config. Run `nhost config pull` first if cloud has drifted, then merge CrewUp settings before `npm run deploy:auth`.

### Optional airline + `same_airline` (Option A)

Airline affiliation is **optional** (`profiles.airline_id` nullable). The JWT claim does not require every user to pick an airline:

| Layer | Behavior |
|---|---|
| **JWT** | Unset `airline_id` → sentinel `00000000-0000-0000-0000-000000000000` (see `lib/airlineClaim.ts` / `functions/_lib/airlineClaim.ts`) |
| **Hasura read** | `same_airline` rows only match when viewer claim equals target/creator `airline_id` and target has a non-null airline |
| **Hasura write** | `events` insert/update rejects `visibility_scope: same_airline` unless creator has `profiles.airline_id` |
| **presence-compute** | Downgrades `same_airline` → `friends` when user has no airline |
| **App UI** | Hides `same_airline` visibility when no airline; normalizes on profile save |
| **Session refresh** | Call `refreshSessionClaims()` (or sign out/in) after changing `airline_id` so the JWT claim updates |

After changing custom claims, redeploy project config (`npm run deploy:auth`) and have clients refresh tokens.

Assign staff roles in SQL or dashboard:

```sql
INSERT INTO auth.user_roles (user_id, role) VALUES ('<uuid>', 'staff_admin');
```

## Auth emails

Every template in `nhost/emails/<locale>/<template>/` (verify, password reset, email change, magic link, sign-in code) is generated from one layout by `scripts/build-emails.mjs`. Edit the copy or layout there, then run `npm run build:emails`; `npm run check:emails` fails if the files on disk have drifted. Don't edit `body.html` by hand, and don't run the vendored `emails/generator` — it would overwrite them with Nhost's defaults.

The header image loads from `https://crewup.app/email/crewup-wordmark-lime-2x.png`; the source is `nhost/emails/assets/crewup-wordmark-lime-2x.png`. Until it's hosted there, clients show the lime "crewup" alt text instead. Only `en` is sent today (`auth.user.locale.allowed`).

## GraphQL Actions

| Mutation | Function | Purpose |
|---|---|---|
| `parseRoster(fileId: uuid!)` | `/v1/client/roster-parse` | Requires current roster AI consent (`ROSTER_CONSENT_REQUIRED` otherwise). PDF text → redaction → Gemini Flash-Lite → layovers for confirmation. The uploaded file is deleted when the call ends; the daily purge cron sweeps roster files older than an hour |
| `submitReport(...)` | `/v1/client/submit-report` | Create safety report |

Admin portal also calls `POST /v1/admin/events/create` (not a Hasura Action) to create platform-hosted events.

## Event triggers & cron

| Trigger | Table / schedule | Function |
|---|---|---|
| `rosters_presence_compute` | `rosters` insert/update/delete | `/v1/internal/presence-compute` |
| `messages_notify` | `messages` insert | `/v1/internal/notification-dispatch` |
| `notification_digest_daily` | `0 8 * * *` | `/v1/internal/notification-dispatch` (`mode: digest`) |

Event/cron calls require header `nhost-webhook-secret` = `NHOST_WEBHOOK_SECRET`.

## Functions (local smoke tests)

```bash
# OAuth stubs
curl -i https://local.functions.local.nhost.run/v1/client/oauth-wechat

# parseRoster (requires user JWT)
curl -i https://local.functions.local.nhost.run/v1/client/roster-parse \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":{"name":"parseRoster"},"input":{"fileId":"00000000-0000-0000-0000-000000000001"},"session_variables":{}}'
```

## Secrets

Local: [`.secrets`](.secrets) (gitignored). Template: [`.secrets.example`](.secrets.example).

Cloud: `nhost secrets create|update` per environment.

| Variable | Used by |
|---|---|
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Nhost Auth → Google OAuth provider |
| `ROSTER_LLM_PROVIDER` (`openrouter`, or `none` to turn off), `OPENROUTER_API_KEY`, `ROSTER_LLM_MODELS` (comma-separated, first choice first), `ROSTER_LLM_ALLOW_RAW_FILES` | `roster-parse`, through OpenRouter. `ROSTER_LLM_ALLOW_RAW_FILES=true` sends a PDF as the file first, then as redacted text. No quotes needed in the Nhost dashboard. Measure accuracy per route with `npm run eval:roster -- <folder>` (see `scripts/roster-eval.mjs`) |
| `ROSTER_AI_PROVIDER_NAME` (optional) | Provider named on the roster AI consent screen (`client/roster/consent`). Changing it, or the provider, asks everyone to consent again |
| `RESEND_API_KEY`, `STAFF_ALERT_EMAIL`, `STAFF_ALERT_FROM` (optional) | New-report email to the moderation inbox from `submit-report` |
| `FCM_SERVER_KEY` / `APNS_KEY` | `notification-dispatch` (push stub) |
| `NHOST_WEBHOOK_SECRET` | Event triggers + cron |
| `NHOST_ADMIN_SECRET` | Functions → Hasura `service` role |

## Google OAuth

Google generates the credentials — you do **not** invent a Client ID or Client Secret. Create them in [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services** → **Credentials** → **Create credentials** → **OAuth client ID** → type **Web application**.

### Redirect URIs (required in Google)

Add **both** if you use local dev and Nhost Cloud:

| Environment | Authorized JavaScript origin | Authorized redirect URI |
|---|---|---|
| Local (`nhost up`) | `https://local.auth.local.nhost.run` | `https://local.auth.local.nhost.run/v1/signin/provider/google/callback` |
| Cloud | `https://<subdomain>.auth.<region>.nhost.run` | `https://<subdomain>.auth.<region>.nhost.run/v1/signin/provider/google/callback` |

Replace `<subdomain>` and `<region>` with your Nhost Cloud project values (e.g. `abcdefgh`, `eu-central-1`). Find the exact callback URL in the Nhost Dashboard → **Authentication** → **Google** when enabling the provider.

OAuth consent screen: while in **Testing**, add your Google account under **Test users**. For production, complete Google's verification (or use a custom auth domain on Nhost).

### Wire secrets into `crew-up-nhost`

`nhost/nhost.toml` references:

```toml
[auth.method.oauth.google]
enabled = true
clientId = '{{ secrets.GOOGLE_CLIENT_ID }}'
clientSecret = '{{ secrets.GOOGLE_CLIENT_SECRET }}'
```

**Local** — add to `.secrets` (gitignored):

```bash
GOOGLE_CLIENT_ID='123456789-xxxx.apps.googleusercontent.com'
GOOGLE_CLIENT_SECRET='GOCSPX-xxxxxxxx'
```

Then restart: `nhost down && nhost up`

**Nhost Cloud** — set the same keys in Dashboard → **Settings** → **Secrets**, or:

```bash
nhost secrets create GOOGLE_CLIENT_ID --value '123456789-xxxx.apps.googleusercontent.com'
nhost secrets create GOOGLE_CLIENT_SECRET --value 'GOCSPX-xxxxxxxx'
```

Use separate Google OAuth clients (or separate secret values) per environment (local vs dev vs prod) if redirect URIs differ.

## Sign in with Apple

App Store Guideline 4.8 requires it because the app offers Google. The iOS app signs in natively (`expo-apple-authentication`) and sends Apple's identity token to `/signin/idtoken` with a nonce, so no browser redirect is involved. `nhost.toml` sets `audience` to the bundle id `com.banamedia.crewup`.

1. Apple Developer → **Identifiers**: enable **Sign in with Apple** on the App ID.
2. **Keys**: create a key with Sign in with Apple and download the `.p8` once.
3. Optional for web: create a **Services ID** and add the Nhost callback `https://<subdomain>.auth.<region>.nhost.run/v1/signin/provider/apple/callback`.
4. Set `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_SERVICES_ID` and `APPLE_PRIVATE_KEY` (the `.p8` contents) in `.secrets` locally and with `nhost secrets create` in the cloud. Never paste them into chat or commit them.

Apple may hand out a private-relay email. That's fine: onboarding collects the name and handle, and the relay address still receives mail.

## Validation

```bash
nhost config validate
npm run config:validate
```

With Docker running:

```bash
nhost up
# In Hasura console: confirm tables tracked, run parseRoster / insert roster → presence rows
```

## Deploy

1. Connect this repo to a Nhost Cloud project (GitHub integration).
2. Use separate projects for dev / staging / production (see nhost-prd §7.2).
3. Push `nhost/migrations`, `nhost/metadata`, `functions/`, and `nhost/nhost.toml`.

## Known MVP simplifications

- Presence/event visibility filters omit friends-of-friends graph and block-list joins (Phase 2 hardening).
- Roster parsing returns mock data until OCR provider is integrated.
- Push notifications log only when FCM/APNS keys are unset.
- WeChat/LINE OAuth endpoints return `501`.
