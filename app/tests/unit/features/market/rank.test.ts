// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/market/rank`
 * Purpose: Unit tests for the market ranker: consent gate, value formula, seeks badge, reward parsing and order.
 * Scope: Pure functions only.
 * Invariants: CONSENT_OR_UNLISTED, VALUE_NOT_READINESS, UNKNOWN_SORTS_LAST.
 * Side-effects: none
 * Links: src/features/market/services/rank.ts
 * @public
 */

import { describe, expect, it } from "vitest";

import {
	type MarketCandidate,
	marketValue,
	parseReward,
	rankMarketTickets,
	seeks,
} from "@/features/market/services/rank";

function scores(
	axes: Partial<
		Record<
			"goal" | "time" | "unblocks" | "ease" | "confidence" | "agent",
			number
		>
	>,
): MarketCandidate["scores"] {
	return Object.fromEntries(
		Object.entries(axes).map(([k, v]) => [k, { v: v as number }]),
	);
}

function candidate(
	id: string,
	labels: string[],
	axes: Parameters<typeof scores>[0] = {},
): MarketCandidate {
	return {
		id,
		title: id,
		status: "needs_triage",
		labels,
		scores: scores(axes),
	};
}

const CONSENTED = ["market", "consent:cogni-owned", "target:red"];

describe("marketValue", () => {
	it("is (goal + time + unblocks) x confidence / 5", () => {
		expect(
			marketValue(
				candidate("a", CONSENTED, {
					goal: 3,
					time: 2,
					unblocks: 3,
					confidence: 3,
				}),
			),
		).toBe(4.8);
	});

	it("ignores ease and agent", () => {
		const base = { goal: 4, time: 4, unblocks: 4, confidence: 5 };
		const hard = marketValue(
			candidate("h", CONSENTED, { ...base, ease: 1, agent: 1 }),
		);
		const easy = marketValue(
			candidate("e", CONSENTED, { ...base, ease: 5, agent: 5 }),
		);
		expect(hard).toBe(12);
		expect(easy).toBe(hard);
	});

	it("is null when any value axis is unknown", () => {
		expect(
			marketValue(candidate("u", CONSENTED, { goal: 3, time: 2, unblocks: 3 })),
		).toBeNull();
		expect(
			marketValue(
				candidate("z", CONSENTED, {
					goal: 0,
					time: 2,
					unblocks: 3,
					confidence: 3,
				}),
			),
		).toBeNull();
	});
});

describe("seeks", () => {
	it("asks for a human below agent 3 or when unknown", () => {
		expect(seeks(candidate("a", CONSENTED, { agent: 2 }))).toBe("human");
		expect(seeks(candidate("b", CONSENTED))).toBe("human");
		expect(seeks(candidate("c", CONSENTED, { agent: 3 }))).toBe("any");
	});
});

describe("parseReward", () => {
	it("accepts integer points in range only", () => {
		expect(parseReward(["reward:50"])).toBe(50);
		expect(parseReward(["reward:0"])).toBeNull();
		expect(parseReward(["reward:1001"])).toBeNull();
		expect(parseReward(["reward:5.5"])).toBeNull();
		expect(parseReward(["reward:abc"])).toBeNull();
		expect(parseReward([])).toBeNull();
	});
});

describe("rankMarketTickets", () => {
	it("refuses market items without consent and skips non-market items", () => {
		const board = rankMarketTickets([
			candidate("task.1", ["market"]),
			candidate("task.2", ["other", "consent:cogni-owned"]),
			candidate("task.3", CONSENTED),
		]);
		expect(board.items.map((t) => t.id)).toEqual(["task.3"]);
		expect(board.unlisted).toEqual([{ id: "task.1", reason: "no_consent" }]);
	});

	it("orders by value, then reward, then id, with unknown value last", () => {
		const value = { goal: 3, time: 3, unblocks: 3, confidence: 5 };
		const board = rankMarketTickets([
			candidate("task.9", [...CONSENTED, "reward:10"]),
			candidate("task.4", [...CONSENTED, "reward:10"], value),
			candidate("task.3", [...CONSENTED, "reward:50"], value),
			candidate("task.2", [...CONSENTED, "reward:10"], {
				...value,
				goal: 5,
				agent: 1,
				ease: 1,
			}),
			candidate("task.1", [...CONSENTED, "reward:10"], value),
		]);
		expect(board.items.map((t) => t.id)).toEqual([
			"task.2",
			"task.3",
			"task.1",
			"task.4",
			"task.9",
		]);
		expect(board.items[0]).toMatchObject({
			seeks: "human",
			reward: 10,
			consent: "cogni-owned",
		});
	});

	it("lists only cogni-owned consent with a known Cogni node target", () => {
		const board = rankMarketTickets([
			candidate("task.5", ["market", "consent:cogni-owned", "target:operator"]),
			candidate("task.6", ["market", "consent:scope-doc-1", "target:operator"]),
			candidate("task.7", [
				"market",
				"consent:cogni-owned",
				"target:example.com",
			]),
			candidate("task.8", ["market", "consent:cogni-owned"]),
			candidate("task.9", [...CONSENTED, "reward:lots"]),
		]);
		expect(board.items).toHaveLength(2);
		expect(board.items.find((t) => t.id === "task.5")).toMatchObject({
			target: "operator",
			consent: "cogni-owned",
			reward: null,
		});
		expect(board.items.find((t) => t.id === "task.9")?.reward).toBeNull();
		expect(board.unlisted).toEqual([
			{ id: "task.6", reason: "consent_unverified" },
			{ id: "task.7", reason: "unknown_target" },
			{ id: "task.8", reason: "unknown_target" },
		]);
	});
});
