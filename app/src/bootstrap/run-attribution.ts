// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/run-attribution`
 * Purpose: This node's one binding of `@cogni/work-items` `createRunAttribution`: the run scope it reads and the logger it writes to.
 * Scope: Composition only. The builders (`actingPrincipal`, `routeAttribution`, `runAttribution`, `attributionFields`) live in the package.
 * Invariants:
 *   - ACTOR_IS_THE_PRINCIPAL: the actor is the run scope's `principalId`, never the subject (`tests/unit/bootstrap/write-attribution.test.ts`).
 * Side-effects: none at import
 * @internal
 */

import { actingPrincipal, createRunAttribution, WRITE_RUN_KINDS } from "@cogni/work-items";
import { getExecutionScope } from "@/adapters/server/ai/execution-scope";
import { makeLogger } from "@/shared/observability";

/** Require complete host-owned run facts only at write time; reads remain available. */
export function runAttributionScope() {
  const scope = getExecutionScope();
  actingPrincipal(scope);
  if (!scope.runId || !scope.runKind || !WRITE_RUN_KINDS.includes(scope.runKind)) {
    throw new Error("write denied: run attribution incomplete");
  }
  return scope;
}

/** The attribution of a write made by a graph tool: the current run scope's principal, subject and run. */
export const runAttribution = createRunAttribution({
  scope: runAttributionScope,
  log: makeLogger({ component: "write-attribution" }),
});
