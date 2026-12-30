// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import type { WorkItem } from "@cogni/work-items";
import { toWorkItemId, rankScore } from "@cogni/work-items";
import type { WorkItemsDoltgresPort } from "@cogni/work-items/adapters/doltgres";
import { createWorkItemCapability } from "../../../src/bootstrap/capabilities/work-item";
const scores = {
  goal: { v: 3 },
  time: { v: 2 },
  unblocks: { v: 1 },
  ease: { v: 3 },
  confidence: { v: 2 },
  agent: { v: 3 },
};
const item = {
  id: toWorkItemId("task.0001"),
  type: "task",
  title: "Scored",
  status: "cancelled",
  node: "red",
  actor: "either",
  assignees: [],
  externalRefs: [],
  labels: [],
  specRefs: [],
  revision: 2,
  deployVerified: false,
  createdAt: "2026-10-23",
  updatedAt: "2026-10-23",
  scores,
} as WorkItem;
describe("RED live score writer", () => {
  it("resolves each actor at invocation, reads six fields/rank and fails closed without actor", async () => {
    let actor = "actor-a";
    const patch = vi.fn().mockResolvedValue(item);
    const capability = createWorkItemCapability({
      workItemQuery: {} as never,
      workItemCommand: {} as never,
      backlogReader: {
        get: vi.fn(),
        list: vi.fn().mockResolvedValue({ items: [item] }),
      },
      backlogWriter: {
        store: { patch: patch as WorkItemsDoltgresPort["patch"] },
        attribution: () => {
          if (!actor) throw new Error("authenticated actor required");
          return { actor };
        },
      },
    });
    const input = {
      id: item.id,
      expectedRevision: 1,
      reason: "test change",
      set: { scores },
    };
    await capability.patch(input);
    actor = "actor-b";
    const result = await capability.patch(input);
    expect(patch.mock.calls.map((call) => call[1])).toEqual([
      { actor: "actor-a" },
      { actor: "actor-b" },
    ]);
    expect(result.scores).toEqual(scores);
    expect(result.rankScore).toBe(rankScore(scores));
    expect((await capability.query({ ids: [item.id] }))[0]?.scores).toEqual(
      scores
    );
    actor = "";
    await expect(capability.patch(input)).rejects.toThrow(
      "authenticated actor"
    );
    expect(patch).toHaveBeenCalledTimes(2);
    actor = "actor-b";
    await expect(
      capability.patch({
        id: item.id,
        reason: "test change",
        set: { priority: 1 },
      })
    ).rejects.toThrow("node admin");
    expect(patch).toHaveBeenCalledTimes(2);
  });
  it("forwards the required reason and the cites to the live store (task.0086)", async () => {
    const patch = vi.fn().mockResolvedValue(item);
    const capability = createWorkItemCapability({
      workItemQuery: {} as never,
      workItemCommand: {} as never,
      backlogWriter: {
        store: { patch: patch as WorkItemsDoltgresPort["patch"] },
        attribution: () => ({ actor: "actor-a" }),
      },
    });
    const cites = [{ id: "change-history-design" }];
    await capability.patch({
      id: item.id,
      reason: "scope follows the design",
      cites,
      set: { rank: 2 },
    });
    expect(patch).toHaveBeenCalledWith(
      {
        id: item.id,
        reason: "scope follows the design",
        cites,
        set: { rank: 2 },
      },
      { actor: "actor-a" }
    );
  });
  it("forwards mixed triage plus foreign content unchanged and preserves the package ownership denial", async () => {
    const denied = Object.assign(
      new Error("Not authorized to mutate work item"),
      { name: "WorkItemAuthorizationError" }
    );
    const patch = vi.fn().mockRejectedValue(denied);
    const capability = createWorkItemCapability({
      workItemQuery: {} as never,
      workItemCommand: {} as never,
      backlogWriter: {
        store: { patch },
        attribution: () => ({ actor: "foreign-creator" }),
      },
    });
    const input = {
      id: item.id,
      expectedRevision: 1,
      reason: "test change",
      set: { scores, summary: "foreign content" },
    };
    await expect(capability.patch(input)).rejects.toBe(denied);
    expect(patch).toHaveBeenCalledWith(input, { actor: "foreign-creator" });
  });
});
