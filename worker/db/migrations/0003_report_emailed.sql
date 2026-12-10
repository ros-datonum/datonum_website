-- The full report email goes out once per workflow row; this is when it was sent.
ALTER TABLE workflows ADD COLUMN report_emailed_at INTEGER;
