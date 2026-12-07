-- Outdoor air quality and window condensation alerts; tonight's forecast low for condensation.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('co2','offline','aqi','condensation'));
-- threshold: AQI level for 'aqi'; unused (0) for 'condensation'. On by default, like the others.
INSERT INTO alert_rules (house_id, kind, threshold) SELECT id, 'aqi', 101 FROM houses ON CONFLICT DO NOTHING;
INSERT INTO alert_rules (house_id, kind, threshold) SELECT id, 'condensation', 0 FROM houses ON CONFLICT DO NOTHING;

ALTER TABLE outdoor_areas ADD COLUMN IF NOT EXISTS nws_forecast text;          -- NWS forecast URL for the area
ALTER TABLE outdoor_areas ADD COLUMN IF NOT EXISTS tonight_low_c real;
ALTER TABLE outdoor_areas ADD COLUMN IF NOT EXISTS tonight_start timestamptz;  -- when that night's forecast period starts
ALTER TABLE outdoor_areas ADD COLUMN IF NOT EXISTS forecast_fetched_at timestamptz;
