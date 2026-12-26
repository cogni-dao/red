// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/market/services/rank`
 * Purpose: Rank Red's market tickets by value, independent of who can do the work.
 * Scope: Pure functions over work-item summaries; no IO.
 * Invariants:
 *   - CONSENT_OR_UNLISTED: a `market` item lists only with `consent:cogni-owned` and a `target:` naming a known Cogni node;
 *     anything else is unlisted with a reason (authorized defense only). External consent refs are not verifiable yet.
 *   - VALUE_NOT_READINESS: marketValue = (goal + time + unblocks) x confidence / 5; ease and agent never lower it.
 *   - UNKNOWN_SORTS_LAST: any of those four axes missing or 0 makes the value null, sorted after known values.
 * Side-effects: none
 * Links: https://red.cognidao.org/knowledge/red-security-market-design, task.0027
 * @public
 */

export const MARKET_LABEL = "market";
export const MAX_REWARD_POINTS = 1000;
export const COGNI_OWNED_CONSENT = "cogni-owned";

/** Cogni-owned nodes a `consent:cogni-owned` ticket may target. */
export const COGNI_OWNED_TARGETS: ReadonlySet<string> = new Set([
	"operator",
	"node-template",
	"red",
	"poly",
	"beacon",
	"toks5",
	"levelup",
]);

/** The summary fields the ranker reads; a structural subset of `WorkItemSummary`. */
export interface MarketCandidate {
	readonly id: string;
	readonly title: string;
	readonly status: string;
	readonly labels: readonly string[];
	readonly scores?: Readonly<Record<string, { readonly v: number }>>;
}

export type MarketSeeks = "human" | "any";

export interface MarketTicket {
	readonly id: string;
	readonly title: string;
	readonly status: string;
	readonly target: string;
	readonly consent: typeof COGNI_OWNED_CONSENT;
	readonly reward: number | null;
	readonly seeks: MarketSeeks;
	readonly marketValue: number | null;
}

/** no_consent: no consent label. consent_unverified: a consent other than cogni-owned. unknown_target: cogni-owned without a known Cogni node target. */
export type UnlistedReason =
	| "no_consent"
	| "consent_unverified"
	| "unknown_target";

export interface UnlistedTicket {
	readonly id: string;
	readonly reason: UnlistedReason;
}

export interface MarketBoard {
	readonly items: MarketTicket[];
	readonly unlisted: UnlistedTicket[];
}

function labelValue(labels: readonly string[], prefix: string): string | null {
	for (const label of labels) {
		if (label.startsWith(prefix)) {
			const value = label.slice(prefix.length).trim();
			if (value.length > 0) return value;
		}
	}
	return null;
}

function axis(candidate: MarketCandidate, name: string): number {
	const value = candidate.scores?.[name]?.v;
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Integer reward points in 1..MAX_REWARD_POINTS, else null (unrewarded). */
export function parseReward(labels: readonly string[]): number | null {
	const raw = labelValue(labels, "reward:");
	if (raw === null || !/^\d+$/.test(raw)) return null;
	const points = Number(raw);
	return points >= 1 && points <= MAX_REWARD_POINTS ? points : null;
}

/** (goal + time + unblocks) x confidence / 5, or null when any of the four is unknown. */
export function marketValue(candidate: MarketCandidate): number | null {
	const goal = axis(candidate, "goal");
	const time = axis(candidate, "time");
	const unblocks = axis(candidate, "unblocks");
	const confidence = axis(candidate, "confidence");
	if (goal <= 0 || time <= 0 || unblocks <= 0 || confidence <= 0) return null;
	return Math.round(((goal + time + unblocks) * confidence * 100) / 5) / 100;
}

/** Agent readiness below 3 (or unknown) asks for a human; it never lowers value. */
export function seeks(candidate: MarketCandidate): MarketSeeks {
	return axis(candidate, "agent") >= 3 ? "any" : "human";
}

function compareTickets(a: MarketTicket, b: MarketTicket): number {
	if (a.marketValue !== b.marketValue) {
		if (a.marketValue === null) return 1;
		if (b.marketValue === null) return -1;
		return b.marketValue - a.marketValue;
	}
	const rewardA = a.reward ?? 0;
	const rewardB = b.reward ?? 0;
	if (rewardA !== rewardB) return rewardB - rewardA;
	return a.id.localeCompare(b.id);
}

/** Keep `market` items, refuse unconsented ones, and sort by value, reward, then id. */
export function rankMarketTickets(
	candidates: readonly MarketCandidate[],
): MarketBoard {
	const items: MarketTicket[] = [];
	const unlisted: UnlistedTicket[] = [];
	for (const candidate of candidates) {
		if (!candidate.labels.includes(MARKET_LABEL)) continue;
		const consent = labelValue(candidate.labels, "consent:");
		const target = labelValue(candidate.labels, "target:");
		const reason: UnlistedReason | null =
			consent === null
				? "no_consent"
				: consent !== COGNI_OWNED_CONSENT
					? "consent_unverified"
					: target === null || !COGNI_OWNED_TARGETS.has(target)
						? "unknown_target"
						: null;
		if (reason !== null || target === null) {
			unlisted.push({ id: candidate.id, reason: reason ?? "unknown_target" });
			continue;
		}
		items.push({
			id: candidate.id,
			title: candidate.title,
			status: candidate.status,
			target,
			consent: COGNI_OWNED_CONSENT,
			reward: parseReward(candidate.labels),
			seeks: seeks(candidate),
			marketValue: marketValue(candidate),
		});
	}
	items.sort(compareTickets);
	unlisted.sort((a, b) => a.id.localeCompare(b.id));
	return { items, unlisted };
}
