import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes, mcpClientScopes } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";

interface IssuedJson {
  readonly sessionId: string;
  readonly token: string;
  readonly scopes: ReadonlyArray<string>;
  readonly subject: string;
  readonly client: { readonly label?: string };
  readonly expiresAt: string;
}

interface ListedJson {
  readonly sessionId: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
  readonly client: { readonly label?: string };
}

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const lastJson = <A>() =>
  Effect.map(TestConsole.logLines, (lines) => JSON.parse(String(lines.at(-1))) as A);

const issue = (baseDir: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* runCli(["auth", "session", "issue", "--base-dir", baseDir, "--json", ...args]);
    return yield* lastJson<IssuedJson>();
  });

const bearer = (token: string) =>
  ({ cookies: {}, headers: { authorization: `Bearer ${token}` } }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateMcpClient"]
  >[0];

/** What `/mcp` makes of `token`, read from the same T3 home the CLI wrote to. */
const authenticateMcpClient = (baseDir: string, token: string) =>
  Effect.gen(function* () {
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    return yield* Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
      auth.authenticateMcpClient(bearer(token)),
    ).pipe(
      Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config)))),
    );
  });

const policyAt = (policyPath: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
  );

const withPolicy = (policyPath: string) => Effect.provide(policyAt(policyPath));

// No policy file there, so tests run unmanaged even on a machine that has a policy.
const unmanaged = policyAt("/nonexistent/t3code-auth-test/policy.json");

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, unmanaged))(
  (it) => {
    it.effect("issues an MCP client session at the requested access, listed and revocable", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-mcp-access-" });

        const issued = yield* issue(baseDir, [
          "--subject",
          "mcp-client",
          "--access",
          "full-access",
          "--label",
          "fleet harness",
          "--ttl",
          "90d",
        ]);
        assert.equal(issued.subject, "mcp-client");
        assert.equal(issued.client.label, "fleet harness");
        assert.deepEqual(issued.scopes, mcpClientScopes("full-access"));
        const lifetime = DateTime.distance(
          yield* DateTime.now,
          DateTime.makeUnsafe(issued.expiresAt),
        );
        assert.isTrue(Duration.isGreaterThan(lifetime, Duration.days(89)));
        assert.isTrue(Duration.isLessThanOrEqualTo(lifetime, Duration.days(90)));

        const client = yield* authenticateMcpClient(baseDir, issued.token);
        assert.equal(client.access, "full-access");
        assert.equal(client.label, "fleet harness");
        assert.isFalse(client.peerLink);

        yield* runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        const listed = (yield* lastJson<ReadonlyArray<ListedJson>>()).find(
          (session) => session.sessionId === issued.sessionId,
        );
        assert.equal(listed?.subject, "mcp-client");
        assert.deepEqual(listed?.scopes, mcpClientScopes("full-access"));
        assert.equal(listed?.client.label, "fleet harness");

        yield* runCli(["auth", "session", "revoke", "--base-dir", baseDir, issued.sessionId]);
        const afterRevoke = yield* authenticateMcpClient(baseDir, issued.token).pipe(Effect.flip);
        assert.equal(afterRevoke._tag, "ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );

    it.effect(
      "names the access level when the label is missing or blank, and keeps lower levels",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-mcp-levels-" });

          const supervised = yield* issue(baseDir, [
            "--subject",
            "mcp-client",
            "--access",
            "approval-required",
            "--label",
            "   ",
          ]);
          assert.equal(supervised.client.label, "MCP client (approval-required)");
          assert.equal(
            (yield* authenticateMcpClient(baseDir, supervised.token)).access,
            "approval-required",
          );

          const readOnly = yield* issue(baseDir, [
            "--subject",
            "mcp-client",
            "--access",
            "read-only",
          ]);
          assert.deepEqual(readOnly.scopes, mcpClientScopes("read-only"));
          assert.equal((yield* authenticateMcpClient(baseDir, readOnly.token)).access, "read-only");
        }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );

    it.effect("refuses --access without --subject mcp-client, or with --scope", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-mcp-refuse-" });
        const refusal = (args: ReadonlyArray<string>) =>
          runCli(["auth", "session", "issue", "--base-dir", baseDir, ...args]).pipe(
            Effect.flip,
            Effect.map(String),
          );

        assert.include(
          yield* refusal(["--access", "full-access"]),
          "--access sets an MCP client's access level; add --subject mcp-client.",
        );
        assert.include(
          yield* refusal(["--subject", "ci-bot", "--access", "full-access"]),
          "add --subject mcp-client",
        );
        assert.include(
          yield* refusal([
            "--subject",
            "mcp-client",
            "--access",
            "full-access",
            "--scope",
            "orchestration:read",
          ]),
          "--access grants the scopes of its level; remove --scope.",
        );

        yield* runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        assert.deepEqual(yield* lastJson<ReadonlyArray<ListedJson>>(), []);
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );

    it.effect("keeps a session without --access as before", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-plain-issue-" });

        const plain = yield* issue(baseDir, []);
        assert.deepEqual(plain.scopes, AuthStandardClientScopes);
        const mcp = yield* issue(baseDir, [
          "--subject",
          "mcp-client",
          "--scope",
          "orchestration:read",
          "--scope",
          "orchestration:operate",
        ]);
        assert.equal(
          (yield* authenticateMcpClient(baseDir, mcp.token)).access,
          "approval-required",
        );
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );

    it.effect("refuses a level above the managed policy's ceiling", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-mcp-policy-" });
        const policyPath = path.join(baseDir, "policy.json");
        yield* fs.writeFileString(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
        );

        const refused = yield* runCli([
          "auth",
          "session",
          "issue",
          "--base-dir",
          baseDir,
          "--subject",
          "mcp-client",
          "--access",
          "full-access",
        ]).pipe(Effect.flip, Effect.map(String), withPolicy(policyPath));
        assert.include(
          refused,
          "Example Corp limits threads to Auto-accept edits. Issue the session at that level or lower.",
        );

        const atCeiling = yield* issue(baseDir, [
          "--subject",
          "mcp-client",
          "--access",
          "auto-accept-edits",
        ]).pipe(withPolicy(policyPath));
        assert.equal(
          (yield* authenticateMcpClient(baseDir, atCeiling.token)).access,
          "auto-accept-edits",
        );

        yield* runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        assert.deepEqual(
          (yield* lastJson<ReadonlyArray<ListedJson>>()).map((session) => session.sessionId),
          [atCeiling.sessionId],
        );
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );

    it.effect(
      "grants approvalsOperate ONLY when --allow-approvals is passed and refuses invalid flag combinations",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auth-approvals-" });
          const refusal = (args: ReadonlyArray<string>) =>
            runCli(["auth", "session", "issue", "--base-dir", baseDir, ...args]).pipe(
              Effect.flip,
              Effect.map(String),
            );

          // Standard full-access harness token does NOT gain approvalsOperate.
          const harness = yield* issue(baseDir, [
            "--subject",
            "mcp-client",
            "--access",
            "full-access",
            "--label",
            "rainbow harness",
          ]);
          const harnessClient = yield* authenticateMcpClient(baseDir, harness.token);
          assert.equal(harnessClient.access, "full-access");
          assert.isUndefined(harnessClient.approvalsOperate);

          // Opt-in Antiphon token carries signed approvalsOperate: true.
          const antiphon = yield* issue(baseDir, [
            "--subject",
            "mcp-client",
            "--access",
            "full-access",
            "--allow-approvals",
            "--label",
            "rainbow antiphon",
          ]);
          const antiphonClient = yield* authenticateMcpClient(baseDir, antiphon.token);
          assert.equal(antiphonClient.access, "full-access");
          assert.equal(antiphonClient.approvalsOperate, true);
          assert.isFalse(antiphonClient.peerLink);

          // Refusals: missing --access or read-only access.
          assert.include(
            yield* refusal(["--allow-approvals"]),
            "--allow-approvals requires --subject mcp-client and --access <level>.",
          );
          assert.include(
            yield* refusal(["--subject", "mcp-client", "--access", "read-only", "--allow-approvals"]),
            "--allow-approvals cannot be combined with --access read-only.",
          );
        }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
    );
  },
);
