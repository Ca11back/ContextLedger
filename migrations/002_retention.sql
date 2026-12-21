-- The same per-request measurement drives both the one-time backfill and new writes.
-- Measure persisted projections, not the conversation history supplied on every turn.
-- Approximate index overhead from PG 19 samples: request indexes ~2 KiB/root,
-- call origins (two wide indexes) ~3.3x heap, other projections ~2x.
CREATE VIEW archive_request_sizes AS
SELECT request_id, sum(bytes)::bigint AS bytes
FROM (
  SELECT id AS request_id, 2048 + pg_column_size(r.*) AS bytes FROM requests r
  UNION ALL SELECT request_id, octet_length(payload) FROM request_payloads
  UNION ALL SELECT record_id, pg_column_size(t.*)*13/4 FROM tool_call_origins t
  UNION ALL SELECT record_id, pg_column_size(t.*)*2 FROM tool_output_candidates t
  UNION ALL SELECT record_id, pg_column_size(t.*)*2 FROM tool_output_parts t
  UNION ALL SELECT search_record_id, pg_column_size(t.*)*2 FROM search_links t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM interaction_steps t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM interaction_messages t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM interaction_input_context t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM interaction_process t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM reply_replay_observations t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM reply_replay_proofs t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM body_search_candidates t
  UNION ALL SELECT request_id, pg_column_size(t.*)*2 FROM request_thinking t
) charges
GROUP BY request_id;

UPDATE requests r SET archive_bytes=s.bytes
FROM archive_request_sizes s WHERE s.request_id=r.id;

UPDATE archive_usage SET
  allocated=coalesce((SELECT sum(archive_bytes) FROM requests),0)
    + coalesce((SELECT sum(128 + octet_length(compressed)) FROM objects WHERE refcount>0),0),
  records=(SELECT count(*) FROM requests),
  objects=(SELECT count(*) FROM objects);

CREATE FUNCTION adjust_archive_charge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE archive_usage SET allocated=allocated+(NEW.archive_bytes-OLD.archive_bytes);
  RETURN NULL;
END $$;
CREATE TRIGGER adjust_usage AFTER UPDATE OF archive_bytes ON requests
FOR EACH ROW WHEN (NEW.archive_bytes<>OLD.archive_bytes) EXECUTE FUNCTION adjust_archive_charge();
