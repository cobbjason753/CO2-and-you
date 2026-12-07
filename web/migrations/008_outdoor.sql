-- Outdoor weather (NWS) and air quality (AirNow) by ZIP code, shown next to indoor readings.
ALTER TABLE houses ADD COLUMN IF NOT EXISTS zip text;

CREATE TABLE IF NOT EXISTS outdoor_areas (
  zip                 text PRIMARY KEY,                 -- 5-digit US ZIP
  lat                 double precision NOT NULL,        -- ZIP centroid (Census ZCTA)
  lon                 double precision NOT NULL,
  nws_station         text,                             -- nearest NWS observation station
  weather_fetched_at  timestamptz,
  aqi_fetched_at      timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outdoor_readings (
  zip        text NOT NULL REFERENCES outdoor_areas(zip) ON DELETE CASCADE,
  t          timestamptz NOT NULL,                      -- start of the UTC hour
  temp_c     real,
  dew_c      real,
  humidity   real,
  aqi        smallint,                                  -- highest of the pollutants AirNow reports
  aqi_param  text,                                      -- which pollutant set it, e.g. PM2.5
  PRIMARY KEY (zip, t)
);

-- Start from the shipping ZIP of each house's most recent order.
UPDATE houses h SET zip = o.zip
  FROM (SELECT DISTINCT ON (house_id) house_id, substring(ship_to->>'postal_code' from '^\d{5}') AS zip
          FROM orders
         WHERE house_id IS NOT NULL AND ship_to->>'postal_code' ~ '^\d{5}' AND coalesce(ship_to->>'country', 'US') = 'US'
         ORDER BY house_id, created_at DESC) o
 WHERE o.house_id = h.id AND h.zip IS NULL;
