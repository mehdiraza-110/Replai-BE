-- Relay pools are stored by their private WireGuard address (that is what Postal binds to). Blocklists, reverse DNS
-- and SPF only ever see the public address the relay server rewrites it to, so keep that alongside.
ALTER TABLE warmnet_ips ADD COLUMN IF NOT EXISTS public_ip VARCHAR(45);

-- Taken from the SNAT rules on the relay server (IP-Server-SendVybe).
UPDATE warmnet_ips i SET public_ip = v.public_ip, clean = NULL, listings = '[]'::jsonb, last_checked_at = NULL
  FROM (VALUES
  ('10.99.0.11', '62.238.72.77'),
  ('10.99.0.12', '5.222.241.48'),
  ('10.99.0.13', '5.222.252.227'),
  ('10.99.0.14', '5.222.249.173'),
  ('10.99.0.15', '5.222.251.32'),
  ('10.99.0.16', '5.222.246.196'),
  ('10.99.0.17', '5.222.243.245'),
  ('10.99.0.18', '5.222.248.96'),
  ('10.99.0.19', '5.222.251.145'),
  ('10.99.0.20', '5.222.250.188'),
  ('10.99.0.21', '5.222.255.98'),
  ('10.99.0.22', '5.222.246.97'),
  ('10.99.0.23', '5.222.243.94'),
  ('10.99.0.24', '5.222.245.50'),
  ('10.99.0.25', '5.222.247.207'),
  ('10.99.0.26', '5.222.250.100'),
  ('10.99.0.27', '5.222.250.22'),
  ('10.99.0.28', '5.222.252.121'),
  ('10.99.0.29', '5.222.252.188'),
  ('10.99.0.30', '5.222.249.22')
  ) AS v(ip, public_ip)
 WHERE i.ip::text = v.ip AND i.public_ip IS NULL;
