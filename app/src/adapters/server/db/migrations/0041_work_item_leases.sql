-- task.0199: first-pending qualification, approved at
-- contrib-derek-conductor-node-template-49abc916@urga8ip3kr1dj5e17bfo7huvjde1qm73
-- (design_review wia-8397d920-6f11-4e41-a4ae-16ecd4172cab).
-- The native receipt records the original generated SQL at 1795797946353,
-- SHA256 c3d84e16fd3aa02eeef853397063cbd11733398c0ce3fb8b4d37f18d0a5e651e.
-- A receipt establishes provenance only: qualify the actual object unchanged.
-- Custom-function/RLS exception: generated DDL below and the generated snapshot
-- retain the same seven-column schema. No history, ACL or ownership repair.
DO $$
DECLARE
  owner_name text;
  owner_id oid;
  service_name text;
  service_id oid;
  lease_id oid;
  provenance_count integer;
  exact_count integer;
  ledger_sequence text;
BEGIN
  -- Repeat immutable 0040's identity check: it may have committed on a different
  -- connection, or its SET LOCAL ROLE may still be active in this batch.
  SELECT r.rolname, r.oid INTO owner_name, owner_id
  FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.users'::regclass AND NOT r.rolsuper AND NOT r.rolbypassrls;
  IF owner_name IS NULL OR NOT pg_has_role(current_user, owner_name, 'MEMBER') THEN
    RAISE EXCEPTION 'lease qualification requires membership in the non-bypass users owner';
  END IF;
  EXECUTE format('SET LOCAL ROLE %I', owner_name);
  IF current_user <> owner_name OR owner_name !~ '^app_[a-zA-Z0-9_]+$'
    OR NOT has_language_privilege(current_user, 'plpgsql', 'USAGE')
    OR NOT has_schema_privilege(current_user, 'public', 'USAGE')
    OR NOT has_schema_privilege(current_user, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'lease qualification requires the provisioned app owner and schema/language authority';
  END IF;

  -- provision.sh derives app_<node>/service_<node>, and installs service DML
  -- defaults FOR ROLE app_<node>. Never select an arbitrary BYPASSRLS role or
  -- load a runtime DSN. container.ts supplies this separate service client.
  service_name := 'service_' || substr(owner_name, 5);
  SELECT oid INTO service_id FROM pg_roles
  WHERE rolname = service_name AND NOT rolsuper AND rolbypassrls AND rolcanlogin;
  IF service_id IS NULL OR service_id = owner_id
    OR pg_has_role(owner_id, service_id, 'MEMBER')
    OR NOT has_schema_privilege(service_id, 'public', 'USAGE') THEN
    RAISE EXCEPTION 'lease qualification requires the distinct provisioned service role and schema access';
  END IF;
  IF EXISTS (SELECT 1 FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) required(privilege)
    WHERE NOT EXISTS (SELECT 1 FROM pg_default_acl d, LATERAL aclexplode(d.defaclacl) a
      WHERE d.defaclrole = owner_id AND d.defaclobjtype = 'r'
        AND d.defaclnamespace IN (0, 'public'::regnamespace)
        AND a.privilege_type = required.privilege
        AND CASE WHEN a.grantee = 0 THEN true ELSE pg_has_role(service_id, a.grantee, 'USAGE') END)) THEN
    RAISE EXCEPTION 'lease qualification requires all four provisioned service DML defaults';
  END IF;

  -- Drizzle read its watermark as the connection identity before the batch.
  -- Its normal INSERT runs as this owner through transaction end. Check both
  -- effective identities; never grant missing ledger or sequence authority.
  ledger_sequence := pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id');
  IF NOT has_schema_privilege(session_user, 'drizzle', 'USAGE')
    OR NOT has_table_privilege(session_user, 'drizzle.__drizzle_migrations', 'SELECT')
    OR NOT has_schema_privilege(current_user, 'drizzle', 'USAGE')
    OR NOT has_table_privilege(current_user, 'drizzle.__drizzle_migrations', 'SELECT')
    OR NOT has_table_privilege(current_user, 'drizzle.__drizzle_migrations', 'INSERT')
    OR ledger_sequence IS NULL
    OR NOT has_sequence_privilege(current_user, ledger_sequence, 'USAGE')
    OR NOT has_sequence_privilege(current_user, ledger_sequence, 'SELECT') THEN
    RAISE EXCEPTION 'lease qualification requires effective ledger and sequence access';
  END IF;

  lease_id := to_regclass('public.work_item_leases');
  SELECT count(*), count(*) FILTER (WHERE created_at = 1795797946353
    AND hash = 'c3d84e16fd3aa02eeef853397063cbd11733398c0ce3fb8b4d37f18d0a5e651e')
  INTO provenance_count, exact_count FROM drizzle.__drizzle_migrations
  WHERE created_at = 1795797946353
    OR hash = 'c3d84e16fd3aa02eeef853397063cbd11733398c0ce3fb8b4d37f18d0a5e651e';
  IF lease_id IS NULL AND provenance_count = 0 THEN
    CREATE TABLE public."work_item_leases" (
      "work_item_id" text PRIMARY KEY NOT NULL,
      "principal_id" text NOT NULL,
      "run_id" text NOT NULL,
      "lease_token" uuid NOT NULL,
      "claimed_at" timestamp with time zone NOT NULL,
      "expires_at" timestamp with time zone NOT NULL,
      "last_command" text NOT NULL
    );
    ALTER TABLE public.work_item_leases ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.work_item_leases FORCE ROW LEVEL SECURITY;
    lease_id := 'public.work_item_leases'::regclass;
  ELSIF lease_id IS NULL OR provenance_count <> 1 OR exact_count <> 1 THEN
    RAISE EXCEPTION 'lease qualification refuses contradictory historical provenance';
  END IF;

  -- Lock the adopted relation while inspecting it, without reading or changing
  -- its protected rows. The runner already serializes migration connections.
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = lease_id AND relkind = 'r' AND relowner = owner_id) THEN
    RAISE EXCEPTION 'lease qualification refuses relation/owner drift';
  END IF;
  LOCK TABLE public.work_item_leases IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_am am ON am.oid = c.relam
      WHERE c.oid = lease_id AND c.relkind = 'r' AND c.relpersistence = 'p'
        AND NOT c.relispartition AND NOT c.relhassubclass AND am.amname = 'heap'
        AND c.relowner = owner_id AND c.relrowsecurity AND c.relforcerowsecurity
        AND c.relreplident = 'd' AND c.reloptions IS NULL)
    OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = lease_id)
    OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = lease_id OR inhparent = lease_id)
    OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = lease_id AND NOT tgisinternal)
    OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class = lease_id) THEN
    RAISE EXCEPTION 'lease qualification refuses relation/owner/RLS/policy drift';
  END IF;

  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = lease_id AND attnum > 0) <> 7
    OR EXISTS (
      SELECT 1 FROM (VALUES
        (1, 'work_item_id', 'text'::regtype), (2, 'principal_id', 'text'::regtype),
        (3, 'run_id', 'text'::regtype), (4, 'lease_token', 'uuid'::regtype),
        (5, 'claimed_at', 'timestamptz'::regtype), (6, 'expires_at', 'timestamptz'::regtype),
        (7, 'last_command', 'text'::regtype)
      ) AS expected(num, name, type)
      LEFT JOIN pg_attribute a ON a.attrelid = lease_id AND a.attnum = expected.num
      LEFT JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attname IS DISTINCT FROM expected.name OR a.atttypid IS DISTINCT FROM expected.type
        OR NOT a.attnotnull OR a.attisdropped OR a.atthasdef OR a.atttypmod <> -1
        OR a.attidentity <> '' OR a.attgenerated <> '' OR a.attcollation <> t.typcollation
    ) OR EXISTS (SELECT 1 FROM pg_attrdef WHERE adrelid = lease_id) THEN
    RAISE EXCEPTION 'lease qualification refuses column/type/nullability/default drift';
  END IF;

  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = lease_id) <> 1
    OR NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = lease_id AND contype = 'p' AND conname = 'work_item_leases_pkey'
        AND conkey = ARRAY[1]::smallint[] AND convalidated AND NOT condeferrable
        AND NOT condeferred AND conislocal AND coninhcount = 0)
    OR (SELECT count(*) FROM pg_index WHERE indrelid = lease_id) <> 1
    OR NOT EXISTS (SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.conrelid = lease_id
      WHERE i.indrelid = lease_id AND i.indisprimary AND i.indisunique
        AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
        AND NOT i.indnullsnotdistinct AND NOT i.indisreplident
        AND i.indnatts = 1 AND i.indnkeyatts = 1 AND i.indkey::text = '1'
        AND i.indexprs IS NULL AND i.indpred IS NULL AND c.relkind = 'i'
        AND c.relowner = owner_id AND c.reloptions IS NULL
        AND pg_get_indexdef(i.indexrelid) =
          'CREATE UNIQUE INDEX work_item_leases_pkey ON public.work_item_leases USING btree (work_item_id)') THEN
    RAISE EXCEPTION 'lease qualification refuses primary-key/constraint/index drift';
  END IF;

  IF NOT has_table_privilege(service_id, lease_id, 'SELECT')
    OR NOT has_table_privilege(service_id, lease_id, 'INSERT')
    OR NOT has_table_privilege(service_id, lease_id, 'UPDATE')
    OR NOT has_table_privilege(service_id, lease_id, 'DELETE') THEN
    RAISE EXCEPTION 'lease qualification requires all four provisioned service DML privileges';
  END IF;

  -- Effective privilege queries include inherited and PUBLIC grants. SELECT-only
  -- readers (including provisioned app_readonly) remain intact. Every effective
  -- non-superuser writer must belong to the qualified owner/service boundary.
  -- pg_write_all_data itself is PostgreSQL's predefined NOLOGIN capability;
  -- its members are still checked below, including indirect members.
  -- PUBLIC writes, column grants and delegated grant options cannot hide drift.
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname <> 'pg_write_all_data'
      AND NOT pg_has_role(r.oid, owner_id, 'MEMBER')
      AND NOT pg_has_role(r.oid, service_id, 'MEMBER')
      AND (has_table_privilege(r.oid, lease_id, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(r.oid, lease_id, 'INSERT,UPDATE,REFERENCES')))
    OR EXISTS (SELECT 1 FROM pg_class c,
      LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      WHERE c.oid = lease_id AND a.grantee <> owner_id
        AND (a.is_grantable OR a.privilege_type NOT IN ('SELECT','INSERT','UPDATE','DELETE')))
    OR EXISTS (SELECT 1 FROM pg_attribute c, LATERAL aclexplode(c.attacl) a
      WHERE c.attrelid = lease_id AND c.attnum > 0 AND a.grantee <> owner_id
        AND (a.is_grantable OR a.privilege_type <> 'SELECT')) THEN
    RAISE EXCEPTION 'lease qualification refuses unexplained ACL or effective writer access';
  END IF;
END $$;
--> statement-breakpoint
-- Only Drizzle records the new complete-SQL hash and journal timestamp. Recorded
-- reruns skip by timestamp; activation must independently detect skipped hashes
-- and qualify live schema, service-client identity and producer expiry.
