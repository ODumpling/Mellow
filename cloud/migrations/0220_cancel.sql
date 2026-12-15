-- #22 Cancel runs. A queued attempt is cancelled at once (its job deleted). A running attempt gets
-- `cancel_requested_at`; its worker notices (run notification or heartbeat), stops before the next
-- step, closes the browser context, uploads the evidence collected so far and finishes the attempt
-- `cancelled`. An attempt the reaper or a stopping worker ends after a cancel request ends
-- cancelled as well, and is never retried.
ALTER TABLE attempts ADD COLUMN cancel_requested_at timestamptz;
