-- Cloud agent runs: what a release review covers (`partial` with the stories it names, or `final`),
-- fixed when the run is created. Null for every other run and for runs created before it.
-- Additive only; rollback = drop the column.

-- AlterTable
ALTER TABLE "cloud_agent_runs" ADD COLUMN     "release_scope" JSONB;
