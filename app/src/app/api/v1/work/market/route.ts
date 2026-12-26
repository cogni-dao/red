// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/market/route`
 * Purpose: HTTP endpoint for Red's security market board: consented, rewarded tickets ranked by value.
 * Scope: Auth-protected GET. Auth, logging and error mapping only; the facade reads and ranks.
 * Invariants:
 *   - AUTH_VIA_GETSESSIONUSER: any signed-in human or registered agent may read the board.
 *   - CONSENT_OR_UNLISTED, VALUE_NOT_READINESS (see `@features/market/services/rank`).
 *   - TYPED_ERRORS: backend unavailable or busy → 503; client abort → 499; anything else → 500.
 * Observability: `work.items.list_complete` with routeId `work.market.list`, `listedCount`, `unlistedCount`, `truncated`, `durationMs`.
 * Side-effects: IO (HTTP response, Doltgres read via the facade)
 * Links: https://red.cognidao.org/knowledge/red-security-market-design, task.0027
 * @public
 */

import { NextResponse } from "next/server";

import { WorkItemsBackendNotReadyError } from "@/app/_facades/work/items.server";
import { listMarketBoard } from "@/app/_facades/work/market.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/v1/work/market — the ranked market board. */
export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "work.market.list", auth: { mode: "required", getSessionUser } },
	async (ctx, request) => {
		const startedAt = performance.now();
		try {
			const board = await listMarketBoard({ signal: request.signal });
			logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_LIST_COMPLETE, {
				reqId: ctx.reqId,
				routeId: ctx.routeId,
				durationMs: performance.now() - startedAt,
				listedCount: board.items.length,
				unlistedCount: board.unlisted.length,
				truncated: board.truncated,
			});
			return NextResponse.json(board);
		} catch (e) {
			if (request.signal.aborted) {
				return new NextResponse(null, { status: 499 });
			}
			if (
				e instanceof WorkItemsBackendNotReadyError ||
				(e as Error)?.name === "WorkItemsCapacityError"
			) {
				return NextResponse.json(
					{ error: "work items backend unavailable" },
					{ status: 503 },
				);
			}
			throw e;
		}
	},
);
