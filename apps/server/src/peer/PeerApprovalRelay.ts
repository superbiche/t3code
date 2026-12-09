import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTokenExchangeGrantType,
  CommandId,
  EnvironmentHttpApi,
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type ProviderApprovalDecision,
  type ProviderApprovalFullAccessOverride,
  type ProviderApprovalOption,
  type ProviderRequestKind,
  type RuntimeRequestId,
  type ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** One pending native permission approval extracted from a thread's orchestration V2 projection. */
export interface PendingApprovalView {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly command: string | null;
  readonly toolName: string | null;
  readonly filePaths: ReadonlyArray<string>;
  readonly cwd: string | null;
  readonly reason: string | null;
  readonly fullAccessOverride: ProviderApprovalFullAccessOverride | null;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
}

const PEER_APPROVAL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
] as const;
const PEER_APPROVAL_SCOPE_STRING = PEER_APPROVAL_SCOPES.join(" ");
const PEER_APPROVAL_CLIENT_LABEL = "t3-hub approval relay";
const PEER_RPC_TIMEOUT = Duration.seconds(15);

const PeerApprovalHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .add(EnvironmentHttpApi.groups.auth)
  .annotateMerge(EnvironmentHttpApi.annotations);

const approvalSecretName = (environmentId: EnvironmentId) =>
  `peer-approval-session-${environmentId.replace(/[^A-Za-z0-9_-]/g, "_")}`;

const isApprovalRequestKind = (kind: string): kind is ProviderRequestKind =>
  kind === "command" ||
  kind === "file-read" ||
  kind === "file-change" ||
  kind === "mcp-elicitation" ||
  kind === "permission";

/**
 * Extracts all live pending permission approvals from an orchestration V2 thread projection,
 * enriching each `approval_request` turn item with sibling `command_execution` / `file_change`
 * details when present so callers (e.g. Antiphon's Principle-9 classifier) receive the exact
 * command and paths instead of an opaque summary.
 */
export const extractPendingApprovalsFromProjection = (
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems" | "thread">,
): ReadonlyArray<PendingApprovalView> => {
  const approvals: PendingApprovalView[] = [];
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (!isApprovalRequestKind(request.kind)) continue;
    if (request.responseCapability.type !== "live") continue;

    const approvalItem = projection.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    const nativeItemRef =
      approvalItem?.type === "approval_request" ? approvalItem.nativeItemRef : null;

    const sameNativeItemRef = (
      a: { readonly driver: string; readonly nativeId: string | null } | null,
      b: { readonly driver: string; readonly nativeId: string | null } | null,
    ): boolean =>
      a !== null && b !== null && a.driver === b.driver && a.nativeId !== null && a.nativeId === b.nativeId;

    // Locate any sibling command_execution or file_change item linked to the same native item or node.
    const linkedCommand = projection.turnItems.findLast(
      (candidate) =>
        candidate.type === "command_execution" &&
        (sameNativeItemRef(candidate.nativeItemRef, nativeItemRef) ||
          candidate.nodeId === request.nodeId),
    );
    const linkedFileChange = projection.turnItems.findLast(
      (candidate) =>
        candidate.type === "file_change" &&
        (sameNativeItemRef(candidate.nativeItemRef, nativeItemRef) ||
          candidate.nodeId === request.nodeId),
    );

    const prompt =
      approvalItem?.type === "approval_request" && approvalItem.prompt !== undefined
        ? approvalItem.prompt
        : request.kind;

    let command: string | null = null;
    if (linkedCommand?.type === "command_execution" && linkedCommand.input.trim().length > 0) {
      command = linkedCommand.input.trim();
    } else if (
      approvalItem?.type === "approval_request" &&
      approvalItem.pushHooks !== undefined &&
      approvalItem.pushHooks.commands.length > 0
    ) {
      command = approvalItem.pushHooks.commands.map((c) => c.command).join(" && ");
    } else if (
      request.kind === "command" &&
      approvalItem?.type === "approval_request" &&
      approvalItem.prompt !== undefined &&
      approvalItem.prompt.trim().length > 0
    ) {
      command = approvalItem.prompt.trim();
    }

    const filePaths: string[] = [];
    if (linkedFileChange?.type === "file_change") {
      if (linkedFileChange.changes && linkedFileChange.changes.length > 0) {
        for (const change of linkedFileChange.changes) {
          if (change.path && !filePaths.includes(change.path)) filePaths.push(change.path);
        }
      } else if (linkedFileChange.fileName) {
        filePaths.push(linkedFileChange.fileName);
      }
    }
    if (approvalItem?.type === "approval_request" && approvalItem.pushHooks !== undefined) {
      for (const file of approvalItem.pushHooks.files) {
        if (file && !filePaths.includes(file)) filePaths.push(file);
      }
    }
    if (
      filePaths.length === 0 &&
      (request.kind === "file-change" || request.kind === "file-read") &&
      approvalItem?.type === "approval_request" &&
      approvalItem.prompt !== undefined &&
      approvalItem.prompt.trim().length > 0
    ) {
      filePaths.push(approvalItem.prompt.trim());
    }

    const cwd =
      projection.thread.worktreePath !== null && projection.thread.worktreePath.trim().length > 0
        ? projection.thread.worktreePath
        : null;

    approvals.push({
      requestId: request.id,
      requestKind: request.kind,
      prompt,
      command,
      toolName:
        approvalItem?.type === "approval_request" && approvalItem.appName !== undefined
          ? approvalItem.appName
          : null,
      filePaths,
      cwd,
      reason:
        approvalItem?.type === "approval_request" && approvalItem.reason !== undefined
          ? approvalItem.reason
          : null,
      fullAccessOverride:
        approvalItem?.type === "approval_request" && approvalItem.fullAccessOverride !== undefined
          ? approvalItem.fullAccessOverride
          : null,
      options:
        approvalItem?.type === "approval_request" && approvalItem.options !== undefined
          ? [...approvalItem.options]
          : [],
    });
  }
  return approvals;
};

/**
 * Hub-side relay that inspects and answers pending permission approvals on unmodified linked
 * environments via their existing `POST /api/peer-link/client-pairing` + `POST /oauth/token` +
 * `/ws` RPC (`orchestration.v2.getThreadProjection` and `runtime-request.respond`).
 */
export class PeerApprovalRelay extends Context.Service<
  PeerApprovalRelay,
  {
    readonly listApprovals: (input: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<ReadonlyArray<PendingApprovalView>, OrchestratorMcpFailure>;
    readonly respondToApproval: (input: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
      readonly feedback?: string;
    }) => Effect.Effect<{ readonly sequence: number }, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerApprovalRelay") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;

  const memoryTokens = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const pairingLock = yield* Semaphore.make(1);

  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const apiFor = (origin: string) =>
    HttpApiClient.make(PeerApprovalHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  const loadStoredToken = Effect.fn("PeerApprovalRelay.loadStoredToken")(function* (
    environmentId: EnvironmentId,
  ) {
    const mem = (yield* Ref.get(memoryTokens)).get(environmentId);
    if (mem !== undefined && mem.length > 0) return Option.some(mem);
    const saved = yield* secrets
      .get(approvalSecretName(environmentId))
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(saved)) return Option.none<string>();
    const decoded = new TextDecoder().decode(saved.value).trim();
    if (decoded.length === 0) return Option.none<string>();
    yield* Ref.update(memoryTokens, (current) => new Map(current).set(environmentId, decoded));
    return Option.some(decoded);
  });

  const clearStoredToken = (environmentId: EnvironmentId) =>
    Ref.update(memoryTokens, (current) => {
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    }).pipe(
      Effect.andThen(
        secrets.remove(approvalSecretName(environmentId)).pipe(Effect.ignore),
      ),
    );

  const pairPeerSession = (resolved: PeerLinks.ResolvedPeerLink) =>
    pairingLock.withPermits(1)(
      Effect.gen(function* () {
        if (resolved.link.access !== "full-access") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Linked environment "${resolved.link.label}" is not a full-access link, so t3-hub cannot relay approvals there.`,
          });
        }
        if (resolved.capabilities.linkClientPairing !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Linked environment "${resolved.link.label}" does not advertise linkClientPairing.`,
          });
        }
        const api = yield* apiFor(resolved.url);
        const pairing = yield* api.peerLink
          .clientPairing({
            headers: { authorization: `Bearer ${resolved.token}` },
            payload: {
              scopes: [...PEER_APPROVAL_SCOPES],
              clientLabel: PEER_APPROVAL_CLIENT_LABEL,
            },
          })
          .pipe(
            Effect.timeout(PeerLinks.probeTimeout(resolved.url)),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Could not obtain a scoped approval pairing credential from "${resolved.link.label}".`,
                }),
            ),
          );
        const exchanged = yield* api.auth
          .token({
            headers: {},
            payload: {
              grant_type: AuthTokenExchangeGrantType,
              subject_token: pairing.credential,
              subject_token_type: AuthEnvironmentBootstrapTokenType,
              requested_token_type: AuthAccessTokenType,
              scope: PEER_APPROVAL_SCOPE_STRING,
              client_label: PEER_APPROVAL_CLIENT_LABEL,
              client_device_type: "bot",
            },
          })
          .pipe(
            Effect.timeout(PeerLinks.probeTimeout(resolved.url)),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Could not exchange the approval pairing credential on "${resolved.link.label}".`,
                }),
            ),
          );
        const accessToken = exchanged.access_token;
        yield* Ref.update(memoryTokens, (current) =>
          new Map(current).set(resolved.link.environmentId, accessToken),
        );
        yield* secrets
          .set(approvalSecretName(resolved.link.environmentId), new TextEncoder().encode(accessToken))
          .pipe(Effect.ignore);
        return accessToken;
      }),
    );

  const mintWsTicket = Effect.fn("PeerApprovalRelay.mintWsTicket")(function* (
    resolved: PeerLinks.ResolvedPeerLink,
    sessionToken: string,
  ) {
    const api = yield* apiFor(resolved.url);
    const ticketResult = yield* api.auth
      .webSocketTicket({
        headers: { authorization: `Bearer ${sessionToken}` },
      })
      .pipe(Effect.timeout(PeerLinks.probeTimeout(resolved.url)));
    return Redacted.value(ticketResult.ticket);
  });

  const openPeerWsProtocol = Effect.fn("PeerApprovalRelay.openPeerWsProtocol")(function* (
    environmentId: EnvironmentId,
  ) {
    if (!(yield* links.enabled)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const resolved = yield* links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code:
              error.reason === "unknown_link"
                ? "invalid_request"
                : error.reason === "expired" || error.reason === "incompatible"
                  ? "capability_denied"
                  : "orchestration_error",
            message: error.message,
          }),
      ),
    );
    const existing = yield* loadStoredToken(environmentId);
    let token = Option.isSome(existing) ? existing.value : yield* pairPeerSession(resolved);
    let ticket: string;
    const firstTicket = yield* mintWsTicket(resolved, token).pipe(Effect.result);
    if (firstTicket._tag === "Success") {
      ticket = firstTicket.success;
    } else {
      // Stored peer session may have been revoked or expired; clear and re-pair once.
      yield* clearStoredToken(environmentId);
      token = yield* pairPeerSession(resolved);
      ticket = yield* mintWsTicket(resolved, token).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `Could not open an approval RPC ticket on "${resolved.link.label}".`,
            }),
        ),
      );
    }

    const wsBase = resolved.url.replace(/^http/i, "ws");
    const wsUrl = `${wsBase}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
    const layerSocket = Socket.layerWebSocket(wsUrl).pipe(
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    );
    return RpcClient.layerProtocolSocket().pipe(
      Layer.provide(layerSocket),
      Layer.provide(RpcSerialization.layerJson),
    );
  });

  const listApprovals: PeerApprovalRelay["Service"]["listApprovals"] = Effect.fn(
    "PeerApprovalRelay.listApprovals",
  )(function* ({ environmentId, threadId }) {
    const layerProtocol = yield* openPeerWsProtocol(environmentId);
    const projection = yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup);
        return yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId });
      }).pipe(Effect.provide(layerProtocol)),
    ).pipe(
      Effect.timeout(PEER_RPC_TIMEOUT),
      Effect.mapError((error) => mapRpcFailure(error)),
    );
    return extractPendingApprovalsFromProjection(projection);
  });

  const respondToApproval: PeerApprovalRelay["Service"]["respondToApproval"] = Effect.fn(
    "PeerApprovalRelay.respondToApproval",
  )(function* ({ environmentId, threadId, requestId, decision, feedback }) {
    const commandId = CommandId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const layerProtocol = yield* openPeerWsProtocol(environmentId);
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup);
        return yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId,
          decision,
          ...(feedback !== undefined && feedback.trim().length > 0 ? { feedback } : {}),
        });
      }).pipe(Effect.provide(layerProtocol)),
    ).pipe(
      Effect.timeout(PEER_RPC_TIMEOUT),
      Effect.mapError((error) => mapRpcFailure(error)),
    );
    return { sequence: result.sequence };
  });

  return PeerApprovalRelay.of({ listApprovals, respondToApproval });
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

function mapRpcFailure(error: unknown): OrchestratorMcpFailure {
  if (isOrchestratorMcpFailure(error)) return error;
  const message =
    typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : String(error);
  if (/thread.*not found|unknown thread|deleted/i.test(message)) {
    return new OrchestratorMcpFailure({ code: "thread_not_found", message });
  }
  if (/not pending|already resolved|request.*not found|unknown.*request|not resumable/i.test(message)) {
    return new OrchestratorMcpFailure({ code: "invalid_request", message });
  }
  return new OrchestratorMcpFailure({ code: "orchestration_error", message });
}

export const layer = Layer.effect(PeerApprovalRelay, make);
