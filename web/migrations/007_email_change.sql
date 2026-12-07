-- Email address changes: the customer confirms the new address with a link sent to it.
ALTER TABLE tokens DROP CONSTRAINT IF EXISTS tokens_kind_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_kind_check CHECK (kind IN ('set_password','reset_password','invite','change_email'));
