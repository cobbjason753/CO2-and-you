-- Help assistant (AI chat for setup, how-to and connectivity questions).
-- Messages are stored exactly as sent to / received from the model, so a conversation can be
-- resumed by replaying them unchanged; `text` is the plain text shown in the chat and in admin.
CREATE TABLE IF NOT EXISTS assistant_conversations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  house_id           text REFERENCES houses(id) ON DELETE CASCADE,
  model              text NOT NULL,
  support_request_id bigint REFERENCES support_requests(id) ON DELETE SET NULL,
  input_tokens       bigint NOT NULL DEFAULT 0,   -- uncached input
  cache_read_tokens  bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  output_tokens      bigint NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_conversations_user ON assistant_conversations (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS assistant_conversations_recent ON assistant_conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id               bigserial PRIMARY KEY,
  conversation_id  uuid NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('user', 'assistant')),
  content          jsonb NOT NULL,                -- API content blocks, replayed as-is
  text             text NOT NULL DEFAULT '',      -- what the customer saw ('' for tool-result turns)
  visible          boolean NOT NULL DEFAULT true, -- false for tool-call / tool-result turns
  rating           smallint CHECK (rating IN (-1, 1)),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_messages_conv ON assistant_messages (conversation_id, id);
