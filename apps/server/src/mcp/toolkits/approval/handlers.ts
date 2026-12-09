import { CommandId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerApprovalRelay from "../../../peer/PeerApprovalRelay.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ApprovalToolkit } from "./tools.ts";

const UNAUTHORIZED_APPROVAL_CALLER = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "This session is not authorized to inspect or respond to permission approvals. Issue a dedicated mcp-client session with --allow-approvals.",
});

const assertApprovalCaller = (
  scope: McpInvocationContext.McpInvocationScope,
  isWrite: boolean,
) => {
  if (
    scope.thread !== undefined ||
    scope.client === undefined ||
    scope.client.linked === true ||
    scope.client.approvalsOperate !== true
  ) {
    return Effect.fail(UNAUTHORIZED_APPROVAL_CALLER);
  }
  if (isWrite && scope.client.access === "read-only") {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "This tool changes the environment, and this MCP client was approved for read-only access.",
      }),
    );
  }
  return Effect.void;
};

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `${name} is required.`,
        }),
      )
    : Effect.succeed(value);

const relayUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot relay permission approvals to linked environments.",
});

export const layer = McpToolAccess.toLayer(
  ApprovalToolkit,
  Effect.gen(function* () {
    const relay = yield* Effect.serviceOption(PeerApprovalRelay.PeerApprovalRelay);

    return {
      t3_pending_approval: McpToolAccess.either(
        (input) => input.action === "list",
        McpToolAccess.reads((input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* assertApprovalCaller(scope, false);
            const remoteEnv = PeerForwarding.remoteTarget(scope, input.environmentId);
            if (remoteEnv !== undefined) {
              if (scope.linkedEnvironments === false) {
                return yield* PeerForwarding.linkedEnvironmentsOff;
              }
              if (Option.isNone(relay)) return yield* relayUnavailable;
              const approvals = yield* relay.value.listApprovals({
                environmentId: remoteEnv,
                threadId: input.threadId,
              });
              return { approvals };
            }
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const snapshot = yield* threads
              .getThreadSnapshotWindow(input.threadId, { rowLimit: 200 })
              .pipe(
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "thread_not_found",
                    message: `Thread ${input.threadId} was not found.`,
                  }),
              ),
            );
            return {
              approvals: PeerApprovalRelay.extractPendingApprovalsFromProjection(
                snapshot.projection,
              ),
            };
          }),
        ),
        McpToolAccess.writes((input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* assertApprovalCaller(scope, true);
            const requestId = yield* required(input.requestId, "requestId");
            const decision = yield* required(input.decision, "decision");
            const remoteEnv = PeerForwarding.remoteTarget(scope, input.environmentId);
            if (remoteEnv !== undefined) {
              if (scope.linkedEnvironments === false) {
                return yield* PeerForwarding.linkedEnvironmentsOff;
              }
              if (Option.isNone(relay)) return yield* relayUnavailable;
              return yield* relay.value.respondToApproval({
                environmentId: remoteEnv,
                threadId: input.threadId,
                requestId,
                decision,
                ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
              });
            }
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const random = yield* SecureRandom.SecureRandom;
            const commandId = CommandId.make(yield* random.uuidV4().pipe(Effect.orDie));
            const result = yield* threads
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId: input.threadId,
                requestId,
                decision,
                ...(input.feedback !== undefined && input.feedback.trim().length > 0
                  ? { feedback: input.feedback }
                  : {}),
              })
              .pipe(
                Effect.mapError((error) => {
                  const message =
                    typeof error === "object" && error !== null && "message" in error
                      ? String(error.message)
                      : String(error);
                  const code = /not pending|already resolved|not found|not resumable/i.test(message)
                    ? ("invalid_request" as const)
                    : ("orchestration_error" as const);
                  return new OrchestratorMcpFailure({ code, message });
                }),
              );
            return { sequence: result.sequence };
          }),
        ),
      ),
    };
  }),
);
