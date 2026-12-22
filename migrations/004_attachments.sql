-- The transient upload has no public read endpoint. Only a matching report can claim it.
CREATE TABLE attachment_inbox (
  batch uuid PRIMARY KEY,
  expires_at bigint NOT NULL,
  payload bytea NOT NULL
);
CREATE INDEX attachment_expiry ON attachment_inbox(expires_at);
CREATE TABLE attachment_jobs (
  request_id bigint PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE
);
CREATE TABLE attachment_blobs (
  original_hash text NOT NULL,
  stored_hash text NOT NULL,
  payload bytea NOT NULL,
  PRIMARY KEY(original_hash,stored_hash)
);
CREATE TABLE request_attachments (
  request_id bigint NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  metadata text NOT NULL,
  original_hash text,
  stored_hash text,
  PRIMARY KEY(request_id,ordinal),
  FOREIGN KEY(original_hash,stored_hash) REFERENCES attachment_blobs MATCH FULL
);
CREATE INDEX attachment_references ON request_attachments(original_hash,stored_hash)
  WHERE original_hash IS NOT NULL;

-- All changes use the archive writer lock, including deletion by retention.
CREATE FUNCTION account_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE charge bigint;
BEGIN
  IF TG_TABLE_NAME='attachment_blobs' THEN
    IF TG_OP='INSERT' THEN charge:=256+octet_length(NEW.payload);
    ELSE charge:=-256-octet_length(OLD.payload); END IF;
  ELSIF TG_OP='INSERT' THEN
    charge:=256+octet_length(NEW.metadata);
  ELSE
    charge:=-256-octet_length(OLD.metadata);
    IF OLD.original_hash IS NOT NULL THEN
      DELETE FROM attachment_blobs b WHERE b.original_hash=OLD.original_hash AND b.stored_hash=OLD.stored_hash
        AND NOT EXISTS (SELECT 1 FROM request_attachments a
          WHERE a.original_hash=b.original_hash AND a.stored_hash=b.stored_hash);
    END IF;
  END IF;
  UPDATE archive_usage SET allocated=allocated+charge;
  RETURN NULL;
END $$;
CREATE TRIGGER attachment_sizes AFTER INSERT OR DELETE ON attachment_blobs FOR EACH ROW EXECUTE FUNCTION account_attachments();
CREATE TRIGGER attachment_links AFTER INSERT OR DELETE ON request_attachments FOR EACH ROW EXECUTE FUNCTION account_attachments();
