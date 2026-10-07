-- The experiment has no fixed length: it runs until stopped by hand (or the bankroll falls below $1 with nothing open).
-- The 30 days in the proposal was an observation window before switching to live, not a limit.
ALTER TABLE experiment DROP COLUMN duration_days;
