-- Admin break override entered on a paper recap. Null for every existing shift (no backfill):
-- null means "use the computed deduction from the shift's Break rows".
ALTER TABLE "JobAssignment" ADD COLUMN "breakOverrideMinutes" REAL;
