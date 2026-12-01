// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/work-item-lease-migration`
 * Purpose: Refuse unknown lease adoption and prove the released adapter over qualified SQL.
 * Scope: Real provision.sh, immutable migration prefix, locked runner and separate database roles.
 * Invariants: Both 0040 connection states; unchanged old rows/history; no privilege repair.
 * Side-effects: Isolated test databases/roles and temporary migration folders, removed in teardown.
 * Links: task.0199; fork-train-025-adoption; database-migration-contract
 * @internal
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { toWorkItemId } from "@cogni/work-items";
import { PostgresWorkItemLeaseAdapter } from "@cogni/work-items/adapters/postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, "../../../..");
const migrations = path.join(root, "app/src/adapters/server/db/migrations");
let runnerFolder: string;
let runner: string;
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const node = `lease_${suffix}`;
const roles = {
	app: `app_${node}`,
	service: `service_${node}`,
	readonly: `readonly_${node}`,
	migration: `migration_${node}`,
	outsider: `outsider_${node}`,
	writer: `writer_${node}`,
};
const password = "isolated_lease_fixture";
const historicalTime = 1795797946353;
const historicalHash =
	"c3d84e16fd3aa02eeef853397063cbd11733398c0ce3fb8b4d37f18d0a5e651e";
const lock = String(0x436f676e6901n);
const historicalSql = `CREATE TABLE public.work_item_leases (
 work_item_id text PRIMARY KEY NOT NULL, principal_id text NOT NULL, run_id text NOT NULL,
 lease_token uuid NOT NULL, claimed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, last_command text NOT NULL);
ALTER TABLE public.work_item_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.work_item_leases FORCE ROW LEVEL SECURITY;`;
let admin: postgres.Sql;
let baseline: string;
let through40: string;
let reconciliation: { when: number; hash: string };
const template = `cogni_${node}`;

function urlFor(database: string, role?: string) {
	const supplied = process.env.TEST_POSTGRES_ADMIN_URL;
	if (!supplied)
		throw new Error(
			"Existing component setup must supply its isolated Postgres admin URL",
		);
	const url = new URL(supplied);
	url.pathname = `/${database}`;
	if (role) {
		url.username = role;
		url.password = password;
	}
	return url.toString();
}
const connect = (database: string, role?: string) =>
	postgres(urlFor(database, role), { max: 1, onnotice: () => {} });

async function migrationPrefix(before: number) {
	const folder = await mkdtemp(path.join(tmpdir(), "red-lease-prefix-"));
	await mkdir(path.join(folder, "meta"));
	const journal = JSON.parse(
		await readFile(path.join(migrations, "meta/_journal.json"), "utf8"),
	);
	journal.entries = journal.entries.filter(
		(e: { idx: number }) => e.idx < before,
	);
	await writeFile(
		path.join(folder, "meta/_journal.json"),
		JSON.stringify(journal),
	);
	for (const e of journal.entries)
		await copyFile(
			path.join(migrations, `${e.tag}.sql`),
			path.join(folder, `${e.tag}.sql`),
		);
	return folder;
}

beforeAll(async () => {
	// Dockerfile copies the unchanged runner beside app/node_modules. Stage the
	// same layout: strict pnpm does not expose the app's dependencies at root.
	runnerFolder = await mkdtemp(path.join(root, "app/.lease-migrator-"));
	runner = path.join(runnerFolder, "migrate.mjs");
	await copyFile(path.join(root, "scripts/db/migrate.mjs"), runner);
	admin = connect("postgres");
	const url = new URL(urlFor("postgres"));
	// Reuse the actual per-node provisioner, including app-owner default privileges
	// and a fixture-owned SELECT-only reader. No DSN fallback or shared-role mutation.
	await exec(
		"bash",
		[path.join(root, "infra/compose/runtime/postgres-init/provision.sh")],
		{
			encoding: "utf8",
			env: {
				NODE_ENV: "test",
				PATH: process.env.PATH,
				DB_HOST: url.hostname,
				DB_PORT: url.port,
				POSTGRES_ROOT_USER: url.username,
				POSTGRES_ROOT_PASSWORD: url.password,
				COGNI_NODE_DBS: template,
				LITELLM_DB_NAME: `litellm_${suffix}`,
				APP_DB_PASSWORD: password,
				APP_DB_SERVICE_PASSWORD: password,
				APP_DB_READONLY_USER: roles.readonly,
				APP_DB_READONLY_PASSWORD: password,
			},
		},
	);
	await admin.unsafe(`CREATE ROLE ${roles.migration} LOGIN NOBYPASSRLS PASSWORD '${password}';
    CREATE ROLE ${roles.outsider} LOGIN NOBYPASSRLS PASSWORD '${password}';
    CREATE ROLE ${roles.writer} NOLOGIN NOBYPASSRLS;
    GRANT ${roles.app} TO ${roles.migration}`);
	baseline = await migrationPrefix(39); // Through immutable 0038, before 0040.
	through40 = await migrationPrefix(40);
	const app = connect(template, roles.app);
	try {
		await migrate(drizzle(app), { migrationsFolder: baseline });
	} finally {
		await app.end();
	}
	const journal = JSON.parse(
		await readFile(path.join(migrations, "meta/_journal.json"), "utf8"),
	);
	const entry = journal.entries.at(-1);
	reconciliation = {
		when: entry.when,
		hash: createHash("sha256")
			.update(await readFile(path.join(migrations, `${entry.tag}.sql`)))
			.digest("hex"),
	};
}, 30_000);

afterAll(async () => {
	if (admin) {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${template}`);
		await admin.unsafe(`DROP DATABASE IF EXISTS litellm_${suffix}`);
		for (const role of [
			roles.migration,
			roles.outsider,
			roles.writer,
			roles.service,
			roles.readonly,
			roles.app,
		])
			await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
		await admin.end();
	}
	for (const folder of [baseline, through40, runnerFolder])
		if (folder) await rm(folder, { recursive: true, force: true });
});

type Start = "same batch" | "new connection";
type Harness = {
	app: postgres.Sql;
	service: postgres.Sql;
	migration: postgres.Sql;
	dbAdmin: postgres.Sql;
	database: string;
	adopt: () => Promise<string>;
};
async function fixture(start: Start, run: (h: Harness) => Promise<void>) {
	const database = `lease_${randomUUID().replaceAll("-", "")}`;
	await admin.unsafe(
		`CREATE DATABASE ${database} TEMPLATE ${template} OWNER ${roles.app}`,
	);
	const app = connect(database, roles.app),
		service = connect(database, roles.service);
	const migration = connect(database, roles.migration),
		dbAdmin = connect(database);
	const adopt = async () =>
		(
			await exec(process.execPath, [runner, migrations], {
				// The rollout runner receives ONLY the migration credential, never runtime credentials.
				encoding: "utf8",
				env: {
					NODE_ENV: "test",
					DATABASE_URL: urlFor(database, roles.migration),
					NODE_NAME: "red-lease-test",
				},
				timeout: 20_000,
			})
		).stdout;
	try {
		if (start === "new connection") {
			await migrate(drizzle(migration), { migrationsFolder: through40 });
			// The final runner is a separate process/connection, so 0040's local role is gone.
		}
		await run({ app, service, migration, dbAdmin, database, adopt });
	} finally {
		await Promise.all([
			app.end(),
			service.end(),
			migration.end(),
			dbAdmin.end(),
		]);
		await admin.unsafe(`DROP DATABASE ${database}`);
	}
}

async function historical(h: Harness) {
	await h.app.unsafe(historicalSql);
	await h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${historicalHash},${historicalTime})`;
	await h.service`INSERT INTO work_item_leases VALUES ('task.1234','historical principal','old-run','11111111-1111-4111-8111-111111111111','2026-01-01Z','2026-01-02Z','preserve me exactly')`;
}
const history = (sql: postgres.Sql) =>
	sql`SELECT id,hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY id`;
async function snapshot(h: Harness) {
	const [exists] =
		await h.dbAdmin`SELECT to_regclass('public.work_item_leases')::text AS name`;
	const ledger = await history(h.dbAdmin);
	const retainedRows: Record<string, unknown> = {};
	for (const name of ["unknown_old_leases", "historical_lease_rows"]) {
		const [retained] =
			await h.dbAdmin`SELECT to_regclass(${`public.${name}`}) AS relation`;
		if (retained?.relation)
			retainedRows[name] = await h.dbAdmin.unsafe(
				`SELECT row_to_json(t)::text AS value FROM public.${name} t ORDER BY work_item_id`,
			);
	}
	if (!exists?.name) return { ledger, retainedRows, rows: [], catalog: [] };
	const rows =
		await h.dbAdmin`SELECT row_to_json(t)::text AS value FROM work_item_leases t ORDER BY work_item_id`;
	const catalog =
		await h.dbAdmin`SELECT relowner,relacl::text,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid = 'public.work_item_leases'::regclass`;
	const columns =
		await h.dbAdmin`SELECT a.attnum,a.attname,a.atttypid,a.atttypmod,a.attnotnull,a.attidentity,a.attgenerated,a.attacl::text,pg_get_expr(d.adbin,d.adrelid) AS default_expression FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid = 'public.work_item_leases'::regclass AND a.attnum > 0 ORDER BY a.attnum`;
	const constraints =
		await h.dbAdmin`SELECT oid,conname,pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.work_item_leases'::regclass ORDER BY oid`;
	const indexes =
		await h.dbAdmin`SELECT indexrelid,indisvalid,indisready,pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indrelid = 'public.work_item_leases'::regclass ORDER BY indexrelid`;
	const policies =
		await h.dbAdmin`SELECT * FROM pg_policies WHERE schemaname='public' AND tablename='work_item_leases' ORDER BY policyname`;
	return {
		ledger,
		retainedRows,
		rows,
		catalog,
		columns,
		constraints,
		indexes,
		policies,
	};
}
async function refuses(h: Harness, reason: RegExp = /lease qualification/) {
	const before = await snapshot(h);
	await expect(h.adopt()).rejects.toMatchObject({
		stderr: expect.stringMatching(
			new RegExp(`PostgresError: .*(?:${reason.source})`),
		),
	});
	expect(await snapshot(h)).toEqual(before);
	expect(
		await h.dbAdmin`SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = ${reconciliation.hash}`,
	).toHaveLength(0);
}

for (const start of ["same batch", "new connection"] as const) {
	describe(`0041 with 0040 ${start}`, () => {
		for (const populated of [false, true]) {
			it(`${populated ? "adopts populated exact history" : "creates without prior history"}, preserves rows/history, records once, and runs service leases with app denial`, async () => {
				await fixture(start, async (h) => {
					if (populated) await historical(h);
					// An unrelated unknown old receipt is not lease provenance.
					await h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('unrelated-old-receipt',1795680000000)`;
					const before = await snapshot(h);
					expect(await h.adopt()).toContain("COGNI_MIGRATION_RECEIPT_V1");
					const after = await snapshot(h);
					expect(after.rows).toEqual(before.rows);
					if (populated)
						expect({ ...after, ledger: [] }).toEqual({ ...before, ledger: [] });
					for (const row of before.ledger)
						expect(after.ledger).toContainEqual(row);
					expect(after.ledger).toHaveLength(
						before.ledger.length + (start === "same batch" ? 2 : 1),
					);
					expect(
						after.ledger.filter((r) => r.hash === reconciliation.hash),
					).toEqual([
						{
							id: expect.any(Number),
							hash: reconciliation.hash,
							created_at: String(reconciliation.when),
						},
					]);
					await h.adopt();
					expect(await snapshot(h)).toEqual(after);
					expect(await h.migration`SELECT current_user`).toEqual([
						{ current_user: roles.migration },
					]);
					expect(await h.app`SELECT current_user`).toEqual([
						{ current_user: roles.app },
					]);
					expect(await h.service`SELECT current_user`).toEqual([
						{ current_user: roles.service },
					]);
					const leases = new PostgresWorkItemLeaseAdapter(h.service);
					const owner = {
						id: toWorkItemId("task.9876"),
						principalId: "real-service-client",
						runId: randomUUID(),
					};
					const first = await leases.claim({ ...owner, command: "claim" });
					expect(first.active).toBe(true);
					expect(await leases.claim({ ...owner, command: "retry" })).toEqual(
						first,
					);
					expect((await leases.getMany([owner.id])).get(owner.id)).toEqual(
						first,
					);
					const stable = await snapshot(h);
					// Invalid runtime calls exercise the released public adapter; missing
					// tokens must not mutate a lease even below the HTTP validation boundary.
					for (const operation of [leases.heartbeat, leases.release]) {
						await expect(
							Reflect.apply(operation, leases, [owner]),
						).rejects.toThrow();
					}
					await expect(
						leases.claim({ ...owner, runId: "competitor", command: "steal" }),
					).rejects.toThrow();
					for (const invalid of [
						{ ...owner, leaseToken: randomUUID() },
						{ ...owner, principalId: "other", leaseToken: first.leaseToken },
					]) {
						await expect(leases.heartbeat(invalid)).rejects.toThrow();
						await expect(leases.release(invalid)).rejects.toThrow();
					}
					expect(await snapshot(h)).toEqual(stable);
					const beat = await leases.heartbeat({
						...owner,
						leaseToken: first.leaseToken,
						command: "heartbeat",
					});
					expect(beat).toMatchObject({
						leaseToken: first.leaseToken,
						active: true,
						lastCommand: "heartbeat",
					});
					expect(await h.app`SELECT * FROM work_item_leases`).toEqual([]);
					await expect(
						h.app`INSERT INTO work_item_leases VALUES ('task.5555','a','r',${randomUUID()},now(),now(),'forbidden')`,
					).rejects.toMatchObject({ code: "42501" });
					expect(
						await h.app`UPDATE work_item_leases SET last_command='forbidden' RETURNING *`,
					).toEqual([]);
					expect(await h.app`DELETE FROM work_item_leases RETURNING *`).toEqual(
						[],
					);
					expect(
						await leases.release({ ...owner, leaseToken: first.leaseToken }),
					).toMatchObject({ active: false });
					expect(
						await leases.release({ ...owner, leaseToken: first.leaseToken }),
					).toMatchObject({ active: false });
					const successor = await leases.claim({
						...owner,
						runId: "successor",
						command: "new",
					});
					expect(successor.leaseToken).not.toBe(first.leaseToken);
					const protectedRows = await snapshot(h);
					await expect(
						leases.release({ ...owner, leaseToken: first.leaseToken }),
					).rejects.toThrow();
					await expect(
						leases.heartbeat({ ...owner, leaseToken: first.leaseToken }),
					).rejects.toThrow();
					expect(await snapshot(h)).toEqual(protectedRows);
					// Deterministic expiry through the fixture service, not a timer or a fake adapter.
					await h.service`UPDATE work_item_leases SET expires_at = now() - interval '1 second' WHERE work_item_id = ${owner.id}`;
					expect(await leases.getMany([owner.id])).toEqual(new Map());
					await expect(
						leases.heartbeat({
							...owner,
							runId: "successor",
							leaseToken: successor.leaseToken,
						}),
					).rejects.toThrow();
					expect(
						(await leases.claim({ ...owner, command: "after expiry" }))
							.leaseToken,
					).not.toBe(successor.leaseToken);
					const reader = connect(h.database, roles.readonly);
					try {
						expect(await reader`SELECT * FROM work_item_leases`).toHaveLength(
							populated ? 2 : 1,
						);
						await expect(
							reader`UPDATE work_item_leases SET last_command='forbidden'`,
						).rejects.toThrow();
					} finally {
						await reader.end();
					}
				});
			});
		}

		it("refuses a migrator lacking owner membership", async () =>
			fixture(start, async (h) => {
				await admin.unsafe(`REVOKE ${roles.app} FROM ${roles.migration}`);
				// Let Drizzle reach the owner check without inheriting the owner itself.
				await h.app.unsafe(
					`GRANT CREATE ON DATABASE ${h.database} TO ${roles.migration}; GRANT USAGE, CREATE ON SCHEMA drizzle TO ${roles.migration}; GRANT SELECT ON drizzle.__drizzle_migrations TO ${roles.migration}`,
				);
				try {
					await refuses(h, /requires membership/);
				} finally {
					await admin.unsafe(`GRANT ${roles.app} TO ${roles.migration}`);
				}
			}));

		it("rolls back successful lease DDL and pending seed when normal ledger INSERT fails", async () =>
			fixture(start, async (h) => {
				await h.dbAdmin.unsafe(`CREATE FUNCTION public.reject_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.created_at = ${reconciliation.when} THEN RAISE EXCEPTION 'fixture rejects normal reconciliation INSERT'; END IF;
        RETURN NEW; END $$;
        CREATE TRIGGER reject_reconciliation BEFORE INSERT ON drizzle.__drizzle_migrations FOR EACH ROW EXECUTE FUNCTION public.reject_reconciliation()`);
				const principals =
					await h.service`SELECT * FROM agent_principals ORDER BY id`;
				await refuses(h, /fixture rejects normal reconciliation INSERT/);
				expect(
					await h.service`SELECT * FROM agent_principals ORDER BY id`,
				).toEqual(principals);
			}));
	});
}

const provenanceCases: [string, (h: Harness) => Promise<unknown>][] = [
	[
		"table only",
		(h) =>
			h.app`DELETE FROM drizzle.__drizzle_migrations WHERE created_at = ${historicalTime}`,
	],
	[
		"marker only",
		(h) => h.app`ALTER TABLE work_item_leases RENAME TO unknown_old_leases`,
	],
	[
		"wrong hash",
		(h) =>
			h.app`UPDATE drizzle.__drizzle_migrations SET hash='wrong' WHERE created_at = ${historicalTime}`,
	],
	[
		"wrong timestamp",
		(h) =>
			h.app`UPDATE drizzle.__drizzle_migrations SET created_at=1795797946354 WHERE created_at = ${historicalTime}`,
	],
	[
		"duplicate",
		(h) =>
			h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${historicalHash},${historicalTime})`,
	],
	[
		"conflicting hash",
		(h) =>
			h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('conflict',${historicalTime})`,
	],
	[
		"conflicting timestamp",
		(h) =>
			h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${historicalHash},1795797946354)`,
	],
];
it.each(provenanceCases)(
	"refuses %s provenance without changing rows/history",
	async (_name, change) =>
		fixture("new connection", async (h) => {
			await historical(h);
			await change(h);
			await refuses(h);
		}),
);

const driftCases: [string, string][] = [
	["extra column", "ALTER TABLE work_item_leases ADD COLUMN surprise text"],
	["missing column", "ALTER TABLE work_item_leases DROP COLUMN last_command"],
	[
		"wrong type",
		"ALTER TABLE work_item_leases ALTER COLUMN run_id TYPE varchar(64)",
	],
	[
		"nullable column",
		"ALTER TABLE work_item_leases ALTER COLUMN run_id DROP NOT NULL",
	],
	[
		"default",
		"ALTER TABLE work_item_leases ALTER COLUMN last_command SET DEFAULT 'surprise'",
	],
	[
		"column order",
		"ALTER TABLE work_item_leases RENAME COLUMN principal_id TO previous_run; ALTER TABLE work_item_leases RENAME COLUMN run_id TO principal_id; ALTER TABLE work_item_leases RENAME COLUMN previous_run TO run_id",
	],
	[
		"collation",
		'ALTER TABLE work_item_leases ALTER COLUMN run_id TYPE text COLLATE "C"',
	],
	[
		"generated column",
		"ALTER TABLE work_item_leases DROP COLUMN last_command; ALTER TABLE work_item_leases ADD COLUMN last_command text GENERATED ALWAYS AS (run_id) STORED NOT NULL",
	],
	[
		"identity column",
		"ALTER TABLE work_item_leases ADD COLUMN identity_column bigint GENERATED ALWAYS AS IDENTITY",
	],
	[
		"extra CHECK",
		"ALTER TABLE work_item_leases ADD CONSTRAINT unexpected_check CHECK (true)",
	],
	[
		"foreign key",
		"ALTER TABLE work_item_leases ADD CONSTRAINT unexpected_fk FOREIGN KEY (run_id) REFERENCES users(id) NOT VALID",
	],
	[
		"wrong primary key",
		"ALTER TABLE work_item_leases DROP CONSTRAINT work_item_leases_pkey; ALTER TABLE work_item_leases ADD PRIMARY KEY (run_id)",
	],
	[
		"missing primary key",
		"ALTER TABLE work_item_leases DROP CONSTRAINT work_item_leases_pkey",
	],
	[
		"deferrable primary key",
		"ALTER TABLE work_item_leases DROP CONSTRAINT work_item_leases_pkey; ALTER TABLE work_item_leases ADD PRIMARY KEY (work_item_id) DEFERRABLE",
	],
	["extra index", "CREATE INDEX unexpected_index ON work_item_leases (run_id)"],
	[
		"partial index",
		"CREATE INDEX unexpected_partial ON work_item_leases (run_id) WHERE run_id <> ''",
	],
	[
		"expression index",
		"CREATE INDEX unexpected_expression ON work_item_leases (lower(run_id))",
	],
	[
		"included primary key column",
		"ALTER TABLE work_item_leases DROP CONSTRAINT work_item_leases_pkey; ALTER TABLE work_item_leases ADD PRIMARY KEY (work_item_id) INCLUDE (run_id)",
	],
	[
		"invalid primary index",
		"UPDATE pg_index SET indisvalid = false WHERE indrelid = 'public.work_item_leases'::regclass",
	],
	[
		"not-ready primary index",
		"UPDATE pg_index SET indisready = false WHERE indrelid = 'public.work_item_leases'::regclass",
	],
	[
		"wrong UUID type",
		"ALTER TABLE work_item_leases ALTER COLUMN lease_token TYPE text",
	],
	[
		"wrong timestamp type",
		"ALTER TABLE work_item_leases ALTER COLUMN expires_at TYPE timestamp without time zone",
	],
	["RLS disabled", "ALTER TABLE work_item_leases DISABLE ROW LEVEL SECURITY"],
	[
		"FORCE disabled",
		"ALTER TABLE work_item_leases NO FORCE ROW LEVEL SECURITY",
	],
	[
		"policy",
		"CREATE POLICY unexpected_policy ON work_item_leases USING (true)",
	],
	["wrong owner", `ALTER TABLE work_item_leases OWNER TO ${roles.outsider}`],
	[
		"view",
		"ALTER TABLE work_item_leases RENAME TO historical_lease_rows; CREATE VIEW work_item_leases AS SELECT * FROM historical_lease_rows",
	],
	["unlogged relation", "ALTER TABLE work_item_leases SET UNLOGGED"],
	...["SELECT", "INSERT", "UPDATE", "DELETE"].map(
		(privilege): [string, string] => [
			`missing service ${privilege}`,
			`REVOKE ${privilege} ON work_item_leases FROM ${roles.service}`,
		],
	),
	[
		"unexplained direct ACL",
		`GRANT UPDATE ON work_item_leases TO ${roles.outsider}`,
	],
	[
		"unexplained inherited ACL",
		`GRANT UPDATE ON work_item_leases TO ${roles.writer}; GRANT ${roles.writer} TO ${roles.outsider}`,
	],
	["PUBLIC mutation", "GRANT INSERT ON work_item_leases TO PUBLIC"],
	[
		"column mutation",
		`GRANT UPDATE(last_command) ON work_item_leases TO ${roles.outsider}`,
	],
	[
		"service extra authority",
		`GRANT TRUNCATE ON work_item_leases TO ${roles.service}`,
	],
	[
		"service grant option",
		`GRANT SELECT ON work_item_leases TO ${roles.service} WITH GRANT OPTION`,
	],
];
it.each(driftCases)("refuses %s drift without repair", async (_name, sql) =>
	fixture("new connection", async (h) => {
		await historical(h);
		try {
			await h.dbAdmin.unsafe(sql);
			await refuses(h);
		} finally {
			await admin.unsafe(`REVOKE ${roles.writer} FROM ${roles.outsider}`);
		}
	}),
);

it.each(["SELECT", "INSERT", "sequence USAGE", "sequence SELECT"])(
	"refuses insufficient ledger %s authority",
	async (privilege) =>
		fixture("new connection", async (h) => {
			// The ledger is migration-owned, with explicit owner grants. Revoking one is
			// meaningful (owners cannot lose implicit privileges by REVOKE alone).
			await h.dbAdmin.unsafe(`ALTER TABLE drizzle.__drizzle_migrations OWNER TO ${roles.migration};
    GRANT SELECT, INSERT ON drizzle.__drizzle_migrations TO ${roles.app};
    GRANT USAGE, SELECT ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO ${roles.app}`);
			const target = privilege.startsWith("sequence")
				? "SEQUENCE drizzle.__drizzle_migrations_id_seq"
				: "drizzle.__drizzle_migrations";
			await h.dbAdmin.unsafe(
				`REVOKE ${privilege.replace("sequence ", "")} ON ${target} FROM ${roles.app}`,
			);
			await refuses(h);
		}),
);

it("refuses missing service defaults on fresh creation without retaining DDL", async () =>
	fixture("new connection", async (h) => {
		await h.app.unsafe(
			`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE UPDATE ON TABLES FROM ${roles.service}`,
		);
		await refuses(h, /four provisioned service/);
	}));

it.each([
	"superuser",
	"no bypass",
	"no login",
	"missing role",
	"missing schema",
	"owner can become service",
])("refuses service identity error: %s", async (kind) =>
	fixture("new connection", async (h) => {
		await historical(h);
		try {
			if (kind === "superuser")
				await admin.unsafe(`ALTER ROLE ${roles.service} SUPERUSER`);
			if (kind === "no login")
				await admin.unsafe(`ALTER ROLE ${roles.service} NOLOGIN`);
			if (kind === "no bypass")
				await admin.unsafe(`ALTER ROLE ${roles.service} NOBYPASSRLS`);
			if (kind === "missing role")
				await admin.unsafe(
					`ALTER ROLE ${roles.service} RENAME TO missing_${suffix}`,
				);
			if (kind === "missing schema")
				await h.dbAdmin.unsafe(
					`REVOKE USAGE ON SCHEMA public FROM PUBLIC, ${roles.service}`,
				);
			if (kind === "owner can become service")
				await admin.unsafe(`GRANT ${roles.service} TO ${roles.app}`);
			await refuses(h);
		} finally {
			if (kind === "missing role")
				await admin.unsafe(
					`ALTER ROLE missing_${suffix} RENAME TO ${roles.service}`,
				);
			await admin.unsafe(
				`ALTER ROLE ${roles.service} NOSUPERUSER BYPASSRLS LOGIN; REVOKE ${roles.service} FROM ${roles.app}`,
			);
		}
	}),
);

it("detects timestamp skip at activation: a successful runner alone cannot attest qualification", async () =>
	fixture("new connection", async (h) => {
		await h.app`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('future-watermark',${reconciliation.when + 1})`;
		const before = await snapshot(h);
		expect(await h.adopt()).toContain("migrations applied");
		expect(await snapshot(h)).toEqual(before);
		// The required receipt hash/timestamp pair is absent: activation MUST refuse.
		expect(
			(await history(h.dbAdmin)).some(
				(r) =>
					r.hash === reconciliation.hash &&
					r.created_at === String(reconciliation.when),
			),
		).toBe(false);
	}));

it(
	"serializes concurrent real locked runners and records reconciliation exactly once",
	async () =>
		fixture("new connection", async (h) => {
			const blocker = connect(h.database, roles.migration);
			await blocker`SELECT pg_advisory_lock(${lock})`;
			const runs = [h.adopt(), h.adopt()];
			try {
				// Observe both sessions waiting on the real advisory lock, not an elapsed timer.
				let waiters = 0;
				const deadline = Date.now() + 10_000;
				while (waiters < 2 && Date.now() < deadline) {
					const [row] =
						await h.dbAdmin`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`;
					waiters = Number(row?.n);
					if (waiters < 2)
						await new Promise<void>((resolve) => setImmediate(resolve));
				}
				expect(waiters).toBe(2);
			} finally {
				await blocker`SELECT pg_advisory_unlock(${lock})`;
				await blocker.end();
				await Promise.all(runs);
			}
			expect(
				(await history(h.dbAdmin)).filter(
					(r) =>
						r.hash === reconciliation.hash &&
						r.created_at === String(reconciliation.when),
				),
			).toHaveLength(1);
		}),
	20_000,
);

it.each([
	[
		"schema CREATE",
		`ALTER SCHEMA public OWNER TO reconcile_placeholder; REVOKE CREATE ON SCHEMA public FROM PUBLIC, ${roles.app}`,
	],
	[
		"language USAGE",
		`REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC; GRANT USAGE ON LANGUAGE plpgsql TO ${roles.migration}`,
	],
	[
		"catalog visibility",
		"REVOKE SELECT ON pg_catalog.pg_attribute FROM PUBLIC",
	],
] as const)("refuses missing %s authority", async (_name, sql) =>
	fixture("new connection", async (h) => {
		const [identity] = await h.dbAdmin`SELECT current_user`;
		const quoted = `"${String(identity?.current_user).replaceAll('"', '""')}"`;
		await h.dbAdmin.unsafe(sql.replace("reconcile_placeholder", quoted));
		await refuses(h, /lease qualification|permission denied/);
	}),
);

it.each(["SUPERUSER", "BYPASSRLS"])(
	"refuses an unqualified users owner with %s",
	async (attribute) =>
		fixture("new connection", async (h) => {
			await historical(h);
			try {
				await admin.unsafe(`ALTER ROLE ${roles.app} ${attribute}`);
				await refuses(h, /requires membership/);
			} finally {
				await admin.unsafe(`ALTER ROLE ${roles.app} NOSUPERUSER NOBYPASSRLS`);
			}
		}),
);

it("explains inherited service DML and PUBLIC SELECT without widening the app RLS boundary", async () =>
	fixture("new connection", async (h) => {
		await historical(h);
		// Inherited owner privileges satisfy service access. The inverse membership
		// (app can become service) is explicitly refused in the negative matrix.
		await admin.unsafe(`GRANT ${roles.app} TO ${roles.service}`);
		try {
			await h.app.unsafe(
				`REVOKE SELECT, INSERT, UPDATE, DELETE ON work_item_leases FROM ${roles.service}; GRANT SELECT ON work_item_leases TO PUBLIC`,
			);
			const before = await snapshot(h);
			await h.adopt();
			expect((await snapshot(h)).rows).toEqual(before.rows);
			expect(await h.app`SELECT * FROM work_item_leases`).toEqual([]);
			const leases = new PostgresWorkItemLeaseAdapter(h.service);
			expect(
				(
					await leases.claim({
						id: toWorkItemId("task.8765"),
						principalId: "service",
						runId: "inherited",
						command: "claim",
					})
				).active,
			).toBe(true);
		} finally {
			await admin.unsafe(`REVOKE ${roles.app} FROM ${roles.service}`);
		}
	}));

it("keeps the owner through Drizzle's normal ledger INSERT and restores the migration connection identity", async () =>
	fixture("new connection", async (h) => {
		await h.dbAdmin.unsafe(`CREATE FUNCTION public.assert_ledger_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.created_at = ${reconciliation.when} AND (current_user <> '${roles.app}' OR session_user <> '${roles.migration}'
      OR to_regclass('public.work_item_leases') IS NULL) THEN RAISE EXCEPTION 'wrong ledger insertion identity or missing DDL'; END IF;
    RETURN NEW; END $$;
    CREATE TRIGGER assert_ledger_identity BEFORE INSERT ON drizzle.__drizzle_migrations FOR EACH ROW EXECUTE FUNCTION public.assert_ledger_identity()`);
		await migrate(drizzle(h.migration), { migrationsFolder: migrations });
		expect(await h.migration`SELECT current_user, session_user`).toEqual([
			{ current_user: roles.migration, session_user: roles.migration },
		]);
		expect(
			(await history(h.dbAdmin)).filter((r) => r.hash === reconciliation.hash),
		).toHaveLength(1);
	}));
