-- When a session was last used, for the "Where you're signed in" list. Updated at most once an hour. Epoch milliseconds.
ALTER TABLE sessions ADD COLUMN last_seen INTEGER;
