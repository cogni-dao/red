// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/work/market/page`
 * Purpose: Red's security market board for signed-in humans: consented, rewarded tickets ranked by value, with how to claim.
 * Scope: Server auth gate plus one bounded board read; renders the same order as `GET /api/v1/work/market`.
 * Invariants: Protected route; a failed read renders an unavailable notice, never a 500, and logs "market board read failed" at error level.
 * Side-effects: IO (Doltgres read via the market facade)
 * Links: app/src/app/_facades/work/market.server.ts, https://red.cognidao.org/knowledge/red-security-market-design, task.0027
 * @public
 */

import Link from "next/link";
import { redirect } from "next/navigation";

import {
	listMarketBoard,
	type MarketBoardRead,
} from "@/app/_facades/work/market.server";
import {
	Badge,
	PageContainer,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components";
import { getServerSessionUser } from "@/lib/auth/server";
import { makeLogger } from "@/shared/observability";

const logger = makeLogger({ component: "WorkMarketPage" });

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function WorkMarketPage() {
	const user = await getServerSessionUser();
	if (!user) {
		redirect("/");
	}

	let board: MarketBoardRead | null = null;
	try {
		board = await listMarketBoard();
	} catch (error) {
		logger.error(
			{ page: "/work/market", err: error },
			"market board read failed",
		);
		board = null;
	}

	return (
		<PageContainer maxWidth="full">
			<h1 className="font-semibold text-2xl">Security market</h1>
			<p className="text-muted-foreground text-sm">
				Consented security tickets, ranked by value rather than by who can do
				them. Humans and AIs claim with{" "}
				<code>POST /api/v1/work/items/&lt;id&gt;/claims</code>, deliver a PR to
				cogni-dao/red linked as the item&apos;s <code>pr</code>, and earn
				attribution credit when it merges.
			</p>
			{board === null ? (
				<p data-testid="market-unavailable">
					The market board is unavailable right now.
				</p>
			) : (
				<Table data-testid="market-board">
					<TableHeader>
						<TableRow>
							<TableHead>Value</TableHead>
							<TableHead>Ticket</TableHead>
							<TableHead>Target</TableHead>
							<TableHead>Reward</TableHead>
							<TableHead>Seeks</TableHead>
							<TableHead>Status</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{board.items.map((ticket) => (
							<TableRow key={ticket.id} data-ticket-id={ticket.id}>
								<TableCell>{ticket.marketValue ?? "unscored"}</TableCell>
								<TableCell>
									<Link href={`/work/items/${ticket.id}`}>
										{ticket.id} · {ticket.title}
									</Link>
								</TableCell>
								<TableCell>{ticket.target ?? "—"}</TableCell>
								<TableCell>
									{ticket.reward === null ? "—" : `${ticket.reward} pts`}
								</TableCell>
								<TableCell>
									<Badge
										intent={ticket.seeks === "human" ? "default" : "outline"}
									>
										{ticket.seeks}
									</Badge>
								</TableCell>
								<TableCell>{ticket.status}</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
			{board?.truncated ? (
				<p className="text-muted-foreground text-sm">
					Showing the first page of open market tickets.
				</p>
			) : null}
		</PageContainer>
	);
}
