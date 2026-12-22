-- Temporary claim code shown on the e-ink screen of a sensor that isn't in anyone's house.
-- Looked up by hash; the encrypted copy lets the server repeat the same code at each check-in.
CREATE TABLE IF NOT EXISTS screen_codes (
  device_id   text PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  code_hash   text NOT NULL UNIQUE,
  code_enc    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
