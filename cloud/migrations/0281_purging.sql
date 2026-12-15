-- #28 Purges and evidence uploads of the same run are serialized: a purge (or summary expiry)
-- marks its runs before it lists their evidence objects, and storing a bundle locks its run and
-- refuses one marked here (cloud/evidence.ts storeBundle), so no upload commits objects the purge
-- has not listed. A run stays marked if deleting its objects fails, until a retry deletes it.
ALTER TABLE runs ADD COLUMN purging boolean NOT NULL DEFAULT false;
