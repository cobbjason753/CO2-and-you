-- New customers who scan a claim code: the emailed link that creates their account and adds the sensor.
ALTER TABLE tokens DROP CONSTRAINT IF EXISTS tokens_kind_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_kind_check CHECK (kind IN ('set_password','reset_password','invite','change_email','claim_signup'));
