-- Response body excerpts a tester approved for a run: { "urls": [...], "maxChars": n }, URL
-- prefixes relative to the run's base URL. NULL: none (bodies are never recorded).
ALTER TABLE runs ADD COLUMN body_excerpts jsonb;
