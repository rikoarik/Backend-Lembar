-- Additive. Revert application code first, retain nodes and archived items for recovery.
CREATE TABLE catalog_nodes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 scope text NOT NULL, parent_id uuid REFERENCES catalog_nodes(id),
 label text NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 120),
 position int NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX catalog_node_name ON catalog_nodes(tenant_id,scope,coalesce(parent_id,'00000000-0000-0000-0000-000000000000'::uuid),lower(label));
--> statement-breakpoint
ALTER TABLE grades ADD COLUMN level_node uuid REFERENCES catalog_nodes(id), ADD COLUMN level_label text;
--> statement-breakpoint
ALTER TABLE outcomes ADD COLUMN archived boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE teaching_terms (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 school_year text NOT NULL, semester text NOT NULL CHECK(semester IN ('1','2')),
 active boolean NOT NULL DEFAULT false, UNIQUE(workspace_id,school_year,semester)
);
--> statement-breakpoint
CREATE UNIQUE INDEX teaching_one_active ON teaching_terms(workspace_id) WHERE active;
