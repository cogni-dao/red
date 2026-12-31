// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/work/market.server`
 * Purpose: Read Red's open `market` work items and rank them into the market board.
 * Scope: One bounded summary read through the work facade, then the pure market ranker.
 * Invariants:
 *   - BOUNDED_READ: one summary page of at most WORK_SUMMARY_PAGE_MAX open `market` items; `truncated` reports more.
 *   - VALUE_NEUTRAL_PAGE: the page is read oldest first (createdAt asc), never by rankScore, so ease never decides which tickets fall off a truncated page.
 *   - OPEN_ONLY: done and cancelled items never list.
 *   - CONSUME_NOT_FORK: the published summary read owns storage and label filtering.
 * Side-effects: IO (Doltgres read via the work facade)
 * Links: https://red.cognidao.org/knowledge/red-security-market-design, task.0027
 * @internal
 */

import { WORK_SUMMARY_PAGE_MAX } from "@cogni/work-items";

import {
	MARKET_LABEL,
	type MarketBoard,
	rankMarketTickets,
} from "@/features/market/services/rank";
import { listWorkSummaries } from "./items.server";

export const MARKET_OPEN_STATUSES = [
	"needs_triage",
	"needs_research",
	"needs_design",
	"needs_design_review",
	"needs_implement",
	"needs_implementation_review",
	"needs_validation",
	"needs_merge",
	"needs_closeout",
] as const;

export interface MarketBoardRead extends MarketBoard {
	readonly truncated: boolean;
}

export async function listMarketBoard(options?: {
	signal?: AbortSignal;
}): Promise<MarketBoardRead> {
	const page = await listWorkSummaries(
		{
			labels: [MARKET_LABEL],
			statuses: [...MARKET_OPEN_STATUSES],
			limit: WORK_SUMMARY_PAGE_MAX,
			sortBy: "createdAt",
			sortDirection: "asc",
		},
		options?.signal ? { signal: options.signal } : undefined,
	);
	return {
		...rankMarketTickets(page.items),
		truncated: page.pageInfo.hasMore,
	};
}
