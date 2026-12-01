// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/bounded-pools`
 * Purpose: Prove capped runtime pools preserve tenant and harness persistence progress.
 * Scope: Owns a provisioner-backed disposable database and login roles on the component Postgres cluster.
 * Invariants: Real RLS authentication; app max1; service reservation leaves query capacity.
 * Side-effects: IO (testcontainer, migrations, isolated fixture rows).
 * Links: bug.5529, app/src/adapters/server/db
 * @internal
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
	createAppDbClient,
	DrizzleExecutionRequestAdapter,
	withTenantScope,
} from "@cogni/db-client";
import { createServiceDbClient } from "@cogni/db-client/service";
import { toUserId, userActor } from "@cogni/ids";
import { BASE_VALID_ENV } from "@tests/_fixtures/env/base-env";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DrizzleThreadPersistenceAdapter } from "@/adapters/server/ai/thread-persistence.adapter";
import { serverSchema } from "@/shared/env/server-env";

const exec = promisify(execFile);
const node = `pool_${randomUUID().replaceAll("-", "")}`;
const database = `cogni_${node}`;
const roles = {
	app: `app_${node}`,
	service: `service_${node}`,
	readonly: `readonly_${node}`,
};

const poolSchema = serverSchema.pick({
	DB_POOL_MAX: true,
	DB_SERVICE_POOL_MAX: true,
});

describe("bounded runtime pools", () => {
	let admin: ReturnType<typeof postgres>;
	let app: ReturnType<typeof createAppDbClient>;
	let service: ReturnType<typeof createServiceDbClient>;

	beforeAll(async () => {
		const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL;
		if (!adminUrl)
			throw new Error(
				"Component setup must supply its isolated Postgres admin URL",
			);
		admin = postgres(adminUrl, { max: 1 });
		const url = new URL(adminUrl);
		// Use the production provisioner before migrations. It owns public and
		// installs service defaults FOR ROLE app_<node>, without weakening 0041.
		await exec(
			"bash",
			[resolve("../infra/compose/runtime/postgres-init/provision.sh")],
			{
				env: {
					PATH: process.env.PATH,
					DB_HOST: url.hostname,
					DB_PORT: url.port,
					POSTGRES_ROOT_USER: url.username,
					POSTGRES_ROOT_PASSWORD: url.password,
					COGNI_NODE_DBS: database,
					LITELLM_DB_NAME: `litellm_${node}`,
					APP_DB_PASSWORD: "test_app_only",
					APP_DB_SERVICE_PASSWORD: "test_service_only",
					APP_DB_READONLY_USER: roles.readonly,
					APP_DB_READONLY_PASSWORD: "test_readonly_only",
				},
			},
		);
		// Limits remain on distinct real login roles; never change shared CI roles.
		await admin.unsafe(`ALTER ROLE ${roles.app} CONNECTION LIMIT 2;
			ALTER ROLE ${roles.service} CONNECTION LIMIT 4`);
		const appUrl = new URL(adminUrl);
		appUrl.pathname = `/${database}`;
		appUrl.username = roles.app;
		appUrl.password = "test_app_only";
		const migration = postgres(appUrl.toString(), { max: 1 });
		try {
			await migrate(drizzle(migration), {
				migrationsFolder: resolve("src/adapters/server/db/migrations"),
			});
		} finally {
			await migration.end();
		}
		const serviceUrl = new URL(appUrl);
		serviceUrl.username = roles.service;
		serviceUrl.password = "test_service_only";
		const limits = poolSchema.parse({});
		app = createAppDbClient(appUrl.toString(), { max: limits.DB_POOL_MAX });
		service = createServiceDbClient(serviceUrl.toString(), {
			max: limits.DB_SERVICE_POOL_MAX,
		});
	}, 120_000);

	afterAll(async () => {
		await app?.$client.end({ timeout: 1 });
		await service?.$client.end({ timeout: 1 });
		if (admin) {
			await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
			await admin.unsafe(`DROP DATABASE IF EXISTS litellm_${node}`);
			await admin.unsafe(
				`DROP ROLE IF EXISTS ${roles.readonly}, ${roles.service}, ${roles.app}`,
			);
			await admin.end({ timeout: 1 });
		}
	});

	it("validates node policy and preserves configurable, finite factory limits", () => {
		expect(poolSchema.parse({})).toEqual({
			DB_POOL_MAX: 1,
			DB_SERVICE_POOL_MAX: 2,
		});
		expect(
			poolSchema.parse({ DB_POOL_MAX: "3", DB_SERVICE_POOL_MAX: "4" }),
		).toEqual({ DB_POOL_MAX: 3, DB_SERVICE_POOL_MAX: 4 });
		for (const invalid of [
			"0",
			"-1",
			"1.5",
			"Infinity",
			"NaN",
			"",
			"9007199254740992",
		]) {
			expect(poolSchema.safeParse({ DB_POOL_MAX: invalid }).success).toBe(
				false,
			);
		}
		expect(poolSchema.safeParse({ DB_SERVICE_POOL_MAX: "1" }).success).toBe(
			false,
		);
		expect(
			serverSchema.safeParse({ ...BASE_VALID_ENV, DB_POOL_MAX: "0" }).success,
		).toBe(false);
		expect(() =>
			createAppDbClient("postgres://unused:unused@localhost/unused", {
				max: 0,
			}),
		).toThrow("positive safe integer");
	});

	it("atomically leases a null-lease preclaim once and returns the finalized result", async () => {
		const executions = new DrizzleExecutionRequestAdapter(service);
		const key = `claim:${randomUUID()}`;
		const runId = randomUUID();
		const requestHash = "request-hash";
		await executions.createPendingRequest(key, requestHash, runId, null);
		const lease = new Date(Date.now() + 60_000).toISOString();
		const results = await Promise.all([
			executions.createPendingRequest(key, requestHash, runId, null, lease),
			executions.createPendingRequest(key, requestHash, runId, null, lease),
		]);
		expect(results.map((r) => r.status).sort()).toEqual(["claimed", "pending"]);
		for (const result of results)
			if (result.status === "claimed" || result.status === "pending")
				expect(result.request.runId).toBe(runId);
		expect(
			(
				await executions.createPendingRequest(
					key,
					"changed-hash",
					runId,
					null,
					lease,
				)
			).status,
		).toBe("mismatch");
		await executions.finalizeRequest(key, { ok: true, errorCode: null });
		const retry = await executions.checkIdempotency(key, requestHash);
		expect(retry.status).toBe("cached");
		if (retry.status === "cached") expect(retry.request.runId).toBe(runId);
	});

	it("queues concurrent RLS thread operations, idempotency reads and heartbeats within one app session", async () => {
		const alice = toUserId(randomUUID());
		const bob = toUserId(randomUUID());
		const a = new DrizzleThreadPersistenceAdapter(app, userActor(alice));
		const b = new DrizzleThreadPersistenceAdapter(app, userActor(bob));
		const messages = [
			{
				id: "answer",
				role: "assistant" as const,
				parts: [{ type: "text" as const, text: "verified" }],
			},
		];
		await a.saveThread(alice, "poolproof", messages, 0);
		expect(await b.loadThread(alice, "poolproof")).toEqual([]);
		const executions = new DrizzleExecutionRequestAdapter(app);
		const key = `pool:${randomUUID()}`;
		await executions.createPendingRequest(
			key,
			"hash",
			randomUUID(),
			null,
			new Date(Date.now() + 60_000).toISOString(),
		);
		const held = await app.$client.reserve();
		const operations = Promise.all(
			Array.from({ length: 8 }, async (_, n) => {
				const actor = n % 2 === 0 ? alice : bob;
				const scoped = await withTenantScope(app, userActor(actor), (tx) =>
					tx.execute(
						sql`select current_setting('app.current_user_id') as actor`,
					),
				);
				expect(scoped[0]?.actor).toBe(actor);
				await executions.heartbeatRequest(
					key,
					new Date(Date.now() + 60_000).toISOString(),
				);
				expect((await executions.checkIdempotency(key, "hash")).status).toBe(
					"pending",
				);
				expect(await a.loadThread(alice, "poolproof")).toEqual(messages);
			}),
		);
		try {
			const sessions =
				await admin`select count(*)::int as count from pg_stat_activity where usename = ${roles.app}`;
			expect(sessions[0]?.count).toBe(1);
		} finally {
			held.release();
		}
		await operations;
		const identity =
			await app.$client`select current_user as role, current_setting('application_name') as name`;
		expect(identity[0]).toEqual({
			role: roles.app,
			name: "cogni_template_app",
		});
		const sessions =
			await admin`select count(*)::int as count from pg_stat_activity where usename = ${roles.app}`;
		expect(sessions[0]?.count).toBe(1);
	}, 10_000);

	it("makes service queries progress while one session is reserved", async () => {
		const held = await service.$client.reserve();
		try {
			const rows = await service.$client`select current_user as role`;
			expect(rows[0]?.role).toBe(roles.service);
			const sessions =
				await admin`select count(*)::int as count from pg_stat_activity where usename = ${roles.service}`;
			expect(sessions[0]?.count).toBe(2);
		} finally {
			held.release();
		}
	}, 5_000);
});
