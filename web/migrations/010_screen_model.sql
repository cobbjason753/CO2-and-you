-- Screen hardware per device. Firmware with the display layer reports the screen it drives
-- ("oled-128x64", "epd-250x122", ...) in every upload; staff can assign a model for hardware the
-- firmware can't detect by itself (other e-ink sizes), which is sent back in the upload reply.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS screen text;            -- as reported by the device (null = older firmware)
ALTER TABLE devices ADD COLUMN IF NOT EXISTS screen_assigned text;   -- set by staff; null = let the device detect it
