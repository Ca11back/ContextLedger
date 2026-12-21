-- A prompt's identity is immutable. Its visibility depends on the other surviving
-- steps, including those outside the current list filters.
ALTER TABLE interaction_messages ADD COLUMN input_key text;
DROP INDEX interaction_messages_input_key;
UPDATE interaction_messages
SET input_key = preview_json::json->>'inputKey',
    preview_json = (preview_json::jsonb - 'inputKey')::text
WHERE side='input' AND preview_json::json->>'inputKey' IS NOT NULL;
CREATE INDEX interaction_messages_input_key ON interaction_messages(input_key)
  INCLUDE(request_id,message_index) WHERE side='input' AND input_key IS NOT NULL;
ANALYZE interaction_messages;
