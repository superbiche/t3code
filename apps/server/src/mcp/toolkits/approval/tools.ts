import {
  EnvironmentId,
  OrchestrationV2DispatchCommandResult,
  OrchestratorMcpFailure,
  ProviderApprovalDecision,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderRequestKind,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PendingApprovalItem = Schema.Struct({
  requestId: RuntimeRequestId,
  requestKind: ProviderRequestKind,
  prompt: Schema.String,
  command: Schema.NullOr(Schema.String),
  toolName: Schema.NullOr(Schema.String),
  filePaths: Schema.Array(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  fullAccessOverride: Schema.NullOr(ProviderApprovalFullAccessOverride),
  options: Schema.Array(ProviderApprovalOption),
});

/**
 * Hub-only MCP tool for dedicated approval relays (e.g. Antiphon), minted via
 * `t3 auth session issue --subject mcp-client --access <level> --allow-approvals`.
 *
 * Notice `environmentId` uses plain `EnvironmentId` rather than `OrchestratorMcpEnvironmentTarget`:
 * unmodified peers do not expose `t3_pending_approval` on `/mcp`, so the handler itself relays
 * remote environments through `PeerApprovalRelay` over the peer's existing client-pairing + WS RPC.
 */
const PendingApprovalTool = Tool.make("t3_pending_approval", {
  description:
    "Inspect or answer pending native permission approvals on a thread (local or linked environment). Only authorized for dedicated approval-relay sessions minted with `--allow-approvals`; never offered to agent threads or standard harness tokens.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "respond"]),
    environmentId: Schema.optional(EnvironmentId),
    threadId: ThreadId,
    requestId: Schema.optional(RuntimeRequestId),
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  success: Schema.Union([
    Schema.Struct({ approvals: Schema.Array(PendingApprovalItem) }),
    OrchestrationV2DispatchCommandResult,
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Pending permission approvals")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.approvalsCallersOnly);

export const ApprovalToolkit = Toolkit.make(PendingApprovalTool);
