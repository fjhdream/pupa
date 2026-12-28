-- The owner lets the server allow every command this computer's agents ask
-- them to run, without a click.
ALTER TABLE machines ADD COLUMN IF NOT EXISTS auto_approve boolean NOT NULL DEFAULT FALSE;
