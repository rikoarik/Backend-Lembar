-- Additive. Roll back the application first and retain both tables for recovery.
CREATE TABLE teaching_library (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL,
 author_id uuid NOT NULL,
 state text NOT NULL CHECK (state IN ('private','pending','published','returned','archived')),
 content jsonb NOT NULL,
 revision integer NOT NULL DEFAULT 1,
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX teaching_library_scope ON teaching_library(workspace_id,state,author_id);
--> statement-breakpoint
CREATE TABLE teaching_history (
 item_id uuid REFERENCES teaching_library(id) ON DELETE CASCADE,
 revision integer NOT NULL, actor_id uuid NOT NULL,
 state text NOT NULL, content jsonb NOT NULL, created_at timestamptz DEFAULT now(),
 PRIMARY KEY(item_id,revision)
);
--> statement-breakpoint
ALTER TABLE materials ADD COLUMN details jsonb NOT NULL DEFAULT '{}', ADD COLUMN archived boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE teaching_stars (item_id uuid REFERENCES teaching_library(id) ON DELETE CASCADE,user_id uuid NOT NULL,PRIMARY KEY(item_id,user_id));
--> statement-breakpoint
CREATE TABLE teaching_usage (item_id uuid REFERENCES teaching_library(id) ON DELETE CASCADE,job_id text NOT NULL,PRIMARY KEY(item_id,job_id));
--> statement-breakpoint
CREATE TABLE teaching_preferences (workspace_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,curriculum text NOT NULL);
