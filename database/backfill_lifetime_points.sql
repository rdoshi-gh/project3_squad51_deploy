-- Run after add_lifetime_points.sql to include existing redeemable balances.
-- Preserve higher lifetime totals and leave redeemable points unchanged.
-- Safe to repeat: only customers whose lifetime total is lower are updated.
UPDATE customers
SET lifetime_points = points
WHERE lifetime_points < points;
