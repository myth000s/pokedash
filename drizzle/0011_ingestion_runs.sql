CREATE TABLE "ingestion_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE INDEX "ingestion_runs_started_at_idx" ON "ingestion_runs" USING btree ("started_at");--> statement-breakpoint
ALTER TABLE public.ingestion_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pokedash_app_read ON public.ingestion_runs FOR SELECT TO pokedash_app USING (true);
--> statement-breakpoint
CREATE POLICY pokedash_ingest_all ON public.ingestion_runs FOR ALL TO pokedash_ingest USING (true) WITH CHECK (true);
