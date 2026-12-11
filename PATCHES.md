# Fork patches (superbiche/t3code)

This branch carries patches that are not offered upstream. Each one below says
what it does, why it stays in the fork, what it applies to, and how to rebase it.

## `auth-mcp-client-access`: `t3 auth session issue --access`

### What it does

```sh
t3 auth session issue --subject mcp-client --access full-access --label "<host> harness" --ttl 365d
```

The command issues a bearer session that `/mcp` accepts at the chosen access
level: `read-only`, `approval-required` (Supervised), `auto-accept-edits`,
`auto` or `full-access`. These are the same levels as on the OAuth approval page.
The session comes from `EnvironmentAuth.issueMcpClientSession`, the path used by
OAuth sign-ins and `t3 thread`. It therefore carries the level as its
runtime-mode ceiling and holds the level's scopes (`mcpClientScopes`).

- `--ttl` sets its lifetime. The default is the 30 days of an OAuth sign-in.
- `--label` names it. The default, also used for a blank label, is
  `MCP client (<level>)`.
- The command refuses:
  - `--access` without `--subject mcp-client`;
  - `--access` together with `--scope`;
  - a level above the managed policy's `limits.maxRuntimeMode`, which the
    approval page does not offer either.
- `/mcp` still applies the policy ceiling to every call, so a session issued
  before the policy tightened is capped as well.
- Without `--access`, the command behaves as it does upstream.

The session appears in `t3 auth session list` and in Settings → Sharing &
access with subject `mcp-client`, its label and its scopes. The CLI writes the
session directly, as upstream's `issue` does. An already open Sharing & access
view shows it only once the view gets a fresh snapshot, for example on reload. Revoke it there or with
`t3 auth session revoke <id>`. The level is stored in the signed token, not
in the session row. The list therefore shows the level only through the scopes
and the default label:

| Level                               | Scopes |
| ----------------------------------- | ------ |
| read-only                           | 1      |
| Supervised, Auto-accept edits, Auto | 2      |
| Full access                         | 4      |

OAuth sessions have the same limitation upstream.

### Why it stays in the fork

Upstream's `CONTRIBUTING.md` closes feature PRs from people outside the team,
and closes auth features even from vouched contributors unless a maintainer
asked for them. This account is not vouched. As of 2026-11-30 no maintainer has
asked: discussion pingdotgg/t3code#31474 has no maintainer reply. The patch
ships only in the T3 hub image. The hub is the only T3 that issues and accepts
these tokens, so no other install needs it.

### Base

`pingdotgg/t3code` `v0.1.16-nightly.20261211.6055` at `24a51190337` (2026-12-11; originally branched from `71b2abecf1` on 2026-11-30).

The patch touches these files:

- `apps/server/src/auth/EnvironmentAuth.ts`: exports `MCP_CLIENT_SUBJECT` and
  adds an optional `ttl` to `issueMcpClientSession`.
- `apps/server/src/cli/authScopes.ts`: exposes the `--scope` values exactly as
  given.
- `apps/server/src/cli/auth.ts`: adds `--access`.
- `apps/server/src/cli/auth.test.ts`: new tests.
- This file.

### Rebase

```sh
git fetch origin
git rebase origin/main auth-mcp-client-access   # or a nightly tag, e.g. v0.1.15-nightly.<date>
vp test run apps/server/src/cli/auth.test.ts
vp run --filter t3 typecheck
git push --force-with-lease fork auth-mcp-client-access
```

Known upstream overlaps:

- Open upstream PR pingdotgg/t3code#36055 adds the same optional `ttl` to
  `issueMcpClientSession`, with identical lines. If it merges, keep upstream's
  version of that hunk.
- Drop this patch only if upstream ships a way to issue an MCP client session
  at a chosen level without an OAuth sign-in. Refresh tokens alone are not
  enough, because they still need a first OAuth grant, which a headless host
  cannot complete.

### Build

`vp i && vp run t3#build` writes the server bundle and the web client to
`apps/server/dist`. Run it with `node apps/server/dist/bin.mjs serve` from the
built checkout. The bundle is not self-contained: it still loads packages from
the workspace's `node_modules`, so ship it together with them.

Releases ship a self-contained single executable instead. It needs the native
resource monitor (`vp run build:resource-monitor`), then
`node scripts/build-cli-archive.ts --platform linux --arch x64 --version <v> --output-dir <dir>`.

Builds outside pingdotgg/t3code report the `dev` telemetry channel unless
`T3CODE_TELEMETRY_CHANNEL` is set at build time. A `dev` build also honours
`T3CODE_DEV_MANAGED_POLICY_PATH`. `t3 auth session issue` reads the managed
policy itself, so give it the same override as `serve`. Whatever the CLI read,
`/mcp` caps every call to the policy the server loaded.

## `attachment-peer-forwarding`: forward attachment MCP tools by `environmentId`

### What it does

Declares `environmentId: OrchestratorMcpEnvironmentTarget` on the three
attachment MCP tools so `t3-hub` forwards them through `PeerForwarding` to the
named linked environment (just as `t3_thread_send` and `t3_thread_organize`
already do):

- `t3_attachment_prepare_upload` (peer returns its own `uploadUrl` on its origin
  for the signed upload POST; peer handlers already allow linked callers);
- `t3_attachment_discard`;
- `t3_thread_send_attachments` (exempts `t3_thread_send_attachments` from the
  launch-specific attachment refusal in `PeerForwarding.ts`, while keeping the
  refusal for `t3_thread_launch`).

### Why it stays in the fork

Needed by Antiphon in D36 hub mode so screenshots pasted or dropped in the Chief
of Staff composer arrive as native T3 image attachments on the linked
workstation. Only the hub image needs it; workstations keep stock T3 (whose
attachment handlers already set `{ linkedCallers: "allowed" }`). Drop this patch
once upstream adds `environmentId` to `AttachmentToolkit`.

### Files

- `apps/server/src/mcp/toolkits/attachment/tools.ts`
- `apps/server/src/peer/PeerForwarding.ts`
- `apps/server/src/peer/PeerForwarding.test.ts`
- This file.

## `approval-relay`: hub-only `t3_pending_approval` MCP tool & `--allow-approvals` claim

### What it does

Lets a dedicated coordinator surface (Antiphon) inspect and answer pending native T3 permission
approvals (`command`, `file-read`, `file-change`, `mcp-elicitation`, `permission`) across every
linked environment (`rainbow`, `tuxedo`, `agent-dev`, and future hosts) through `t3-hub`, with
**zero patch** to stock upstream T3 servers/AppImages and **strict isolation from agent tokens**:

- Adds opt-in HMAC-signed session claim `apo: 1` (`approvalsOperate`) in `SessionStore.ts`,
  minted ONLY via `t3 auth session issue --subject mcp-client --access <level> --allow-approvals`
  (refused without `--access` or on `read-only`; stripped for peer links).
- Adds `t3_pending_approval` (`action: "list" | "respond"`, optional `environmentId`, `threadId`,
  `requestId`, `decision`, `feedback`) gated BOTH at discovery (`McpSchema.EnabledWhen` =
  `approvalsCallersOnly`) AND at execution (`capability_denied` for every thread token, peer link,
  OAuth client, and standard `T3_MCP_TOKEN` harness session lacking `--allow-approvals`).
- Relays linked environments via `PeerApprovalRelay` using the unmodified peer's existing
  `POST /api/peer-link/client-pairing` (`scopes: ["orchestration:read", "orchestration:operate"]`)
  + `POST /oauth/token` (persisted in `ServerSecretStore` on the hub PVC, auto-re-paired on 401)
  + `POST /api/auth/websocket-ticket` + `/ws` RPC (`orchestration.v2.getThreadProjection` and
  `orchestration.v2.dispatchCommand({ type: "runtime-request.respond" })`).

### Why it stays in the fork

Needed by Antiphon K61 Topic 23 under D36 (all T3 access flows through `t3-hub`; workstations run
unmodified stock T3). Only the hub image needs it; drop if upstream adds an equivalent
non-agent-accessible approval relay API.

### Files

- `apps/server/src/auth/SessionStore.ts`
- `apps/server/src/auth/EnvironmentAuth.ts`
- `apps/server/src/auth/McpOAuth.ts`
- `apps/server/src/cli/auth.ts`
- `apps/server/src/cli/auth.test.ts`
- `apps/server/src/mcp/McpInvocationContext.ts`
- `apps/server/src/mcp/toolkits/approval/tools.ts`
- `apps/server/src/mcp/toolkits/approval/handlers.ts`
- `apps/server/src/mcp/McpHttpServer.ts`
- `apps/server/src/peer/PeerApprovalRelay.ts`
- `apps/server/src/peer/PeerApprovalRelay.test.ts`
- `apps/server/src/server.ts`
- This file.
