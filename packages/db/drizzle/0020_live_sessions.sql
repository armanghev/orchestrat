-- Live sessions: agents started through `orchestrat claude|codex` that people
-- and other agents can send turns to, with their turns, a bounded activity
-- stream per turn and permission prompts answered from the dashboard.
CREATE TABLE "live_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"agent_session_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"harness" text NOT NULL,
	"mode" text NOT NULL,
	"label" text NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"accepts_agent_turns" boolean DEFAULT false NOT NULL,
	"external_session_id" text,
	"capabilities" jsonb,
	"usage" jsonb,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "live_sessions_project_id_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "live_sessions_harness_valid" CHECK ("harness" in ('claude-code', 'codex', 'gemini', 'cursor', 'copilot', 'opencode', 'qwen', 'goose', 'kimi', 'amp', 'acp')),
	CONSTRAINT "live_sessions_mode_valid" CHECK ("mode" in ('headless', 'tui', 'watch')),
	CONSTRAINT "live_sessions_status_valid" CHECK ("status" in ('idle', 'running', 'closed')),
	CONSTRAINT "live_sessions_label_not_blank" CHECK (btrim("label") <> '')
);--> statement-breakpoint
ALTER TABLE "live_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_agent_project_fk" FOREIGN KEY ("project_id","agent_id") REFERENCES "public"."agents"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_agent_session_project_fk" FOREIGN KEY ("project_id","agent_session_id") REFERENCES "public"."agent_sessions"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_sessions_project_status_idx" ON "live_sessions" USING btree ("project_id","status");--> statement-breakpoint
CREATE TABLE "agent_turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"live_session_id" uuid NOT NULL,
	"prompt" text NOT NULL,
	"options" jsonb,
	"origin_type" text NOT NULL,
	"origin_user_id" uuid,
	"origin_agent_id" uuid,
	"origin_live_session_id" uuid,
	"parent_turn_id" uuid,
	"depth" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"result" text,
	"error" text,
	"usage" jsonb,
	"event_count" integer DEFAULT 0 NOT NULL,
	"offered_at" timestamp with time zone,
	"interrupt_requested_at" timestamp with time zone,
	"interrupt_delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "agent_turns_origin_type_valid" CHECK ("origin_type" in ('human', 'agent', 'local')),
	CONSTRAINT "agent_turns_status_valid" CHECK ("status" in ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
	CONSTRAINT "agent_turns_depth_nonnegative" CHECK ("depth" >= 0)
);--> statement-breakpoint
ALTER TABLE "agent_turns" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_live_session_project_fk" FOREIGN KEY ("project_id","live_session_id") REFERENCES "public"."live_sessions"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_origin_agent_project_fk" FOREIGN KEY ("project_id","origin_agent_id") REFERENCES "public"."agents"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_origin_user_id_users_id_fk" FOREIGN KEY ("origin_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_turns_session_status_created_idx" ON "agent_turns" USING btree ("live_session_id","status","created_at");--> statement-breakpoint
CREATE INDEX "agent_turns_origin_agent_created_idx" ON "agent_turns" USING btree ("origin_agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_turns_project_completed_idx" ON "agent_turns" USING btree ("project_id","completed_at");--> statement-breakpoint
CREATE TABLE "agent_turn_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_turn_events_seq_positive" CHECK ("seq" > 0)
);--> statement-breakpoint
ALTER TABLE "agent_turn_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_turn_events" ADD CONSTRAINT "agent_turn_events_turn_id_agent_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."agent_turns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_turn_events_turn_seq_unique" ON "agent_turn_events" USING btree ("turn_id","seq");--> statement-breakpoint
CREATE TABLE "live_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"live_session_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"tool" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decided_by_user_id" uuid,
	"note" text,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "live_approvals_status_valid" CHECK ("status" in ('pending', 'allowed', 'denied', 'expired')),
	CONSTRAINT "live_approvals_decided_by_valid" CHECK ("decided_by" is null or "decided_by" in ('human', 'local'))
);--> statement-breakpoint
ALTER TABLE "live_approvals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "live_approvals" ADD CONSTRAINT "live_approvals_live_session_project_fk" FOREIGN KEY ("project_id","live_session_id") REFERENCES "public"."live_sessions"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_approvals" ADD CONSTRAINT "live_approvals_turn_id_agent_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."agent_turns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_approvals" ADD CONSTRAINT "live_approvals_decided_by_user_id_users_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "live_approvals_session_request_unique" ON "live_approvals" USING btree ("live_session_id","request_id");
