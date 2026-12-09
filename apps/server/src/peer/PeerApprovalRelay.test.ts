import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentHttpApi,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  WsRpcGroup,
  type OrchestrationV2ThreadProjection,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Toolkit } from "effect/ai";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerApprovalRelay from "./PeerApprovalRelay.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "./PeerLinks.testkit.ts";

const hubDescriptor = descriptorOf("environment-hub", "Hub");
const peerDescriptor = descriptorOf("environment-peer", "Rainbow", {
  linkClientPairing: true,
  linkThreadStream: true,
});
const peerThreadId = ThreadId.make("thread:peer-approval-1");
const approvalRequestId = RuntimeRequestId.make("req-approval-1");
const userInputRequestId = RuntimeRequestId.make("req-user-input-1");
const NoTools = Toolkit.make();

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "approval-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "approval-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function sampleProjection(threadId: ThreadId): OrchestrationV2ThreadProjection {
  const now = DateTime.makeUnsafe("2026-12-09T19:00:00.000Z");
  const nodeId = NodeId.make("node:approval-1");
  const userInputNodeId = NodeId.make("node:user-input-1");
  const providerSessionId = ProviderSessionId.make("ps:peer-1");
  return {
    thread: {
      ...McpToolAccessTestkit.liveThreadShell(threadId, { runtimeMode: "auto" }),
      projectId: ProjectId.make("project:peer"),
      worktreePath: "/home/michel/dev/worktrees/antiphon/peer",
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    messages: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    turnItems: [
      {
        id: TurnItemId.make("turn-item:cmd-1"),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver: "claudeAgent", nativeId: "native:cmd-1", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "command_execution",
        status: "running",
        title: "git status --short",
        input: "git status --short",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
      {
        id: TurnItemId.make("turn-item:runtime-request:req-approval-1"),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver: "claudeAgent", nativeId: "native:cmd-1", strength: "strong" },
        parentItemId: null,
        ordinal: 2,
        type: "approval_request",
        status: "running",
        title: "Approve shell command",
        requestId: approvalRequestId,
        requestKind: "command",
        prompt: "Approve shell command",
        reason: "Auto mode asked for review",
        appName: "Bash",
        options: [
          { decision: "accept", label: "Approve once" },
          { decision: "decline", label: "Decline" },
        ],
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
    runtimeRequests: [
      {
        id: approvalRequestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
      {
        id: userInputRequestId,
        nodeId: userInputNodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
    ],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
}

type WsRpcKey = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];
const ApprovalRpcGroup = WsRpcGroup.omit(
  ...([...WsRpcGroup.requests.keys()] as Array<WsRpcKey>).filter(
    (key) =>
      key !== ORCHESTRATION_V2_WS_METHODS.getThreadProjection &&
      key !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ),
);

class PeerAuthApi extends HttpApi.make(EnvironmentHttpApi.identifier).add(
  EnvironmentHttpApi.groups.auth,
) {}

const peerApprovalRoutes = (
  dispatched: Ref.Ref<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
      readonly feedback?: string;
    }>
  >,
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(PeerAuthApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    HttpRouter.use((router) =>
      router.add(
        "GET",
        "/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://127.0.0.1");
          if (
            url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) !==
            String(ORCHESTRATION_PROTOCOL_VERSION)
          ) {
            return HttpServerResponse.empty({ status: 426 });
          }
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const session = yield* auth
            .authenticateWebSocketUpgrade(request, "rpc")
            .pipe(Effect.mapError(() => HttpServerResponse.empty({ status: 401 })));

          const handlers = ApprovalRpcGroup.toLayer({
            [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: ({
              threadId,
            }: {
              readonly threadId: ThreadId;
            }) => Effect.succeed(sampleProjection(threadId)),
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: {
              readonly type: string;
              readonly threadId?: ThreadId;
              readonly requestId?: RuntimeRequestId;
              readonly decision?: ProviderApprovalDecision;
              readonly feedback?: string;
            }) =>
              Effect.gen(function* () {
                if (
                  command.type === "runtime-request.respond" &&
                  command.threadId !== undefined &&
                  command.requestId !== undefined &&
                  command.decision !== undefined
                ) {
                  yield* Ref.update(dispatched, (current) => [
                    ...current,
                    {
                      threadId: command.threadId!,
                      requestId: command.requestId!,
                      decision: command.decision!,
                      ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
                    },
                  ]);
                }
                return { sequence: 77 };
              }),
          } as never);

          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(ApprovalRpcGroup).pipe(
            Effect.provideService(RpcServer.Protocol, protocol),
            Effect.provide(
              Layer.mergeAll(
                handlers,
                RpcAuthorization.layer(session.scopes),
                RpcSerialization.layerJson,
              ),
            ),
            Effect.forkScoped,
          );
          return yield* httpEffect;
        }).pipe(
          Effect.catchIf(
            (e): e is HttpServerResponse.HttpServerResponse =>
              HttpServerResponse.isHttpServerResponse(e),
            Effect.succeed,
          ),
          Effect.provide(RpcSerialization.layerJson),
        ),
      ),
    ),
  );

it.effect("extracts enriched live pending approvals and excludes user_input / non-pending items", () =>
  Effect.sync(() => {
    const approvals = PeerApprovalRelay.extractPendingApprovalsFromProjection(
      sampleProjection(peerThreadId),
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      requestId: approvalRequestId,
      requestKind: "command",
      prompt: "Approve shell command",
      command: "git status --short",
      toolName: "Bash",
      cwd: "/home/michel/dev/worktrees/antiphon/peer",
      reason: "Auto mode asked for review",
      fullAccessOverride: null,
      options: [
        { decision: "accept", label: "Approve once" },
        { decision: "decline", label: "Decline" },
      ],
    });
  }),
);

it.effect(
  "hides and refuses t3_pending_approval for standard T3_MCP_TOKEN, thread, and peer-link callers; allows --allow-approvals callers",
  () =>
    Effect.gen(function* () {
      const localDispatches = yield* Ref.make<ReadonlyArray<string>>([]);
      const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadSnapshotWindow: (threadId) =>
          Effect.succeed({ projection: sampleProjection(threadId) } as never),
        dispatch: (command) =>
          Ref.update(localDispatches, (seen) => [
            ...seen,
            `${command.type}:${"requestId" in command ? command.requestId : ""}`,
          ]).pipe(Effect.as({ sequence: 55 } as never)),
      });
      const testLayer = McpHttpServer.layerApprovalToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(threadsLayer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-approval-mcp-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const isApprovalEnabled = (scope: McpInvocationContext.McpInvocationScope) => {
          const entry = server.tools.find(({ tool }) => tool.name === "t3_pending_approval");
          if (entry === undefined) return Effect.succeed(false);
          const predicate = Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen);
          if (predicate === undefined) return Effect.succeed(true);
          return Effect.sync(() => predicate(mcpClient.initializePayload)).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
        };
        const callApproval = (
          scope: McpInvocationContext.McpInvocationScope,
          args: Record<string, unknown>,
        ) =>
          server
            .callTool({ name: "t3_pending_approval", arguments: args })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );

        const standardHarnessScope: McpInvocationContext.McpInvocationScope = {
          environmentId: hubDescriptor.environmentId,
          requestNamespace: "harness-session",
          thread: undefined,
          client: {
            sessionId: "sess-harness",
            label: "rainbow harness",
            access: "full-access",
            linked: false,
          },
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const threadScope: McpInvocationContext.McpInvocationScope = {
          environmentId: hubDescriptor.environmentId,
          requestNamespace: "thread-session",
          thread: {
            threadId: peerThreadId,
            providerSessionId: "ps-1",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const peerLinkScope: McpInvocationContext.McpInvocationScope = {
          environmentId: hubDescriptor.environmentId,
          requestNamespace: "peer-link-session",
          thread: undefined,
          client: {
            sessionId: "sess-link",
            label: "peer link",
            access: "full-access",
            linked: true,
            approvalsOperate: true,
          },
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const antiphonScope: McpInvocationContext.McpInvocationScope = {
          environmentId: hubDescriptor.environmentId,
          requestNamespace: "antiphon-session",
          thread: undefined,
          client: {
            sessionId: "sess-antiphon",
            label: "rainbow antiphon",
            access: "full-access",
            linked: false,
            approvalsOperate: true,
          },
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };

        // Standard T3_MCP_TOKEN, thread caller, and peer-link caller must NEVER see or invoke t3_pending_approval.
        // Effect's McpServer rejects calls to disabled tools with InvalidParams ("Tool 't3_pending_approval' not found")
        // AND the handler itself also guards with `capability_denied`.
        for (const deniedScope of [standardHarnessScope, threadScope, peerLinkScope]) {
          expect(yield* isApprovalEnabled(deniedScope)).toBe(false);
          const failure = yield* Effect.flip(
            callApproval(deniedScope, {
              action: "list",
              threadId: peerThreadId,
            }),
          );
          expect(String(failure)).toContain("Tool 't3_pending_approval' not found");
        }

        // Dedicated --allow-approvals Antiphon session sees the tool and lists + responds cleanly.
        expect(yield* isApprovalEnabled(antiphonScope)).toBe(true);
        const listed = yield* callApproval(antiphonScope, {
          action: "list",
          threadId: peerThreadId,
        });
        expect(listed.isError).not.toBe(true);
        const listedPayload = decodeJsonText(
          listed.content[0]?.type === "text" ? listed.content[0].text : "{}",
        ) as { approvals: ReadonlyArray<{ requestId: string; command: string | null }> };
        expect(listedPayload.approvals).toMatchObject([
          { requestId: approvalRequestId, command: "git status --short" },
        ]);

        const responded = yield* callApproval(antiphonScope, {
          action: "respond",
          threadId: peerThreadId,
          requestId: approvalRequestId,
          decision: "accept",
          feedback: "Approved in-scope git status.",
        });
        expect(responded.isError).not.toBe(true);
        expect(yield* Ref.get(localDispatches)).toEqual([
          `runtime-request.respond:${approvalRequestId}`,
        ]);
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect(
  "PeerApprovalRelay pairs over /api/peer-link/client-pairing + /oauth/token + /ws RPC and auto-recovers after peer session revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<
          ReadonlyArray<{
            readonly threadId: ThreadId;
            readonly requestId: RuntimeRequestId;
            readonly decision: ProviderApprovalDecision;
            readonly feedback?: string;
          }>
        >([]);

        const peer = yield* servePeer(
          peerDescriptor,
          McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
          peerApprovalRoutes(dispatched),
        );

        const secretsCtx = yield* ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-approval-secrets-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.build,
        );
        const secretsLayer = Layer.succeedContext(secretsCtx);
        const linking = yield* Layer.build(
          layerLinkingEnvironment(hubDescriptor, secretsLayer as typeof ServerSecretStore.layer),
        );
        const links = Context.get(linking, PeerLinks.PeerLinks);
        yield* linkTo(links, peer, "full-access");

        const relayCtx = yield* PeerApprovalRelay.layer.pipe(
          Layer.provide(Layer.succeedContext(linking)),
          Layer.provide(secretsLayer),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const relay = Context.get(relayCtx, PeerApprovalRelay.PeerApprovalRelay);

        // 1. First list pairs a scoped session via /api/peer-link/client-pairing -> /oauth/token -> /ws RPC.
        const approvals = yield* relay.listApprovals({
          environmentId: peerDescriptor.environmentId,
          threadId: peerThreadId,
        });
        expect(approvals).toHaveLength(1);
        expect(approvals[0]).toMatchObject({
          requestId: approvalRequestId,
          command: "git status --short",
          toolName: "Bash",
        });

        // Verify the secret was persisted under ServerSecretStore for reuse.
        const secrets = Context.get(secretsCtx, ServerSecretStore.ServerSecretStore);
        const stored = yield* secrets.get(
          `peer-approval-session-${peerDescriptor.environmentId}`,
        );
        expect(Option.isSome(stored)).toBe(true);

        // 2. Revoke the relay's session on the peer; respondToApproval must transparently re-pair and succeed!
        const activeSessions = yield* peer.auth.listSessions();
        for (const sess of activeSessions) {
          if (sess.client.label?.includes("t3-hub approval relay")) {
            yield* peer.auth.revokeSession(sess.sessionId);
          }
        }

        const result = yield* relay.respondToApproval({
          environmentId: peerDescriptor.environmentId,
          threadId: peerThreadId,
          requestId: approvalRequestId,
          decision: "accept",
          feedback: "Coordinator approved read-only git status.",
        });
        expect(result).toEqual({ sequence: 77 });
        expect(yield* Ref.get(dispatched)).toEqual([
          {
            threadId: peerThreadId,
            requestId: approvalRequestId,
            decision: "accept",
            feedback: "Coordinator approved read-only git status.",
          },
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
