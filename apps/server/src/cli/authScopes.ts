import { AuthGrantScope } from "@t3tools/contracts";
import { Flag } from "effect/cli";

/** The `--scope` values as given; empty when none were. */
export const requestedAuthScopesFlag = (defaults: ReadonlyArray<AuthGrantScope>) =>
  Flag.Literals("scope", AuthGrantScope.literals).pipe(
    Flag.withDescription(
      `Authorization scope to grant. Repeat for multiple scopes; replaces the default set: ${defaults.join(", ")}.`,
    ),
    Flag.atLeast(0),
  );

export const authScopesFlag = (defaults: ReadonlyArray<AuthGrantScope>) =>
  requestedAuthScopesFlag(defaults).pipe(
    Flag.map((scopes) => [...new Set(scopes.length > 0 ? scopes : defaults)]),
  );
