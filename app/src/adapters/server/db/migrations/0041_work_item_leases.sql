-- task.0026: operational work-item leases (ENABLE + FORCE RLS) and agent_roles_live_account_unique from @cogni/agent-grants 0.16.0.
-- Create agent_roles_live_account_unique and drop superseded agent_roles_live_unique to match 0041_snapshot.json and @cogni/agent-grants@0.16.0.
-- Same non-bypass owner role block as 0035/0037/0038 so DDL runs under the owner of public.users.
DO $$
DECLARE owner_name text;
BEGIN
  SELECT r.rolname INTO owner_name FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.users'::regclass AND NOT r.rolsuper AND NOT r.rolbypassrls;
  IF owner_name IS NULL OR NOT pg_has_role(current_user, owner_name, 'MEMBER') THEN
    RAISE EXCEPTION 'work_item_leases migration requires membership in the non-bypass users owner';
  END IF;
  EXECUTE format('SET LOCAL ROLE %I', owner_name);
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "work_item_leases" (
	"work_item_id" text PRIMARY KEY NOT NULL,
	"principal_id" text NOT NULL,
	"run_id" text NOT NULL,
	"lease_token" uuid NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_command" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_item_leases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "work_item_leases" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Create the account-aware unique index and drop the superseded two-column live index (0.16.0 uses bare ON CONFLICT DO NOTHING; matches 0041_snapshot.json).
-- Every database satisfying (principal_user_id, scope) has zero duplicates on (principal_user_id, scope, coalesce(account_id, '')).
CREATE UNIQUE INDEX IF NOT EXISTS "agent_roles_live_account_unique" ON "agent_roles" USING btree ("principal_user_id","scope",coalesce("account_id", '')) WHERE "agent_roles"."revoked_at" IS NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "agent_roles_live_unique";
