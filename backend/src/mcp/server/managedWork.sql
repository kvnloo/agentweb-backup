-- Offline provisioning only. Dedicated local durable volume, private directory (0700).
-- One pilot project per authenticated subject/client. Rotate grant on any
-- scope/source change; never recycle grants. Revoke by deleting the row.
CREATE TABLE grants (
 subject TEXT NOT NULL, client TEXT NOT NULL, tenant TEXT NOT NULL,
 grant_id TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL,
 project TEXT NOT NULL, source TEXT NOT NULL, brand TEXT NOT NULL,
 owner TEXT NOT NULL, backup TEXT NOT NULL,
 route TEXT NOT NULL CHECK(route IN ('template','manual','hermes')),
 PRIMARY KEY(subject,client)
) STRICT;
CREATE TABLE jobs (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, checksum TEXT NOT NULL
) STRICT;
CREATE TABLE receipts (
 scope TEXT NOT NULL, operation TEXT NOT NULL, token TEXT NOT NULL,
 digest TEXT NOT NULL, job TEXT NOT NULL REFERENCES jobs(id),
 PRIMARY KEY(scope,operation,token)
) STRICT;
CREATE TABLE cases (
 job TEXT PRIMARY KEY REFERENCES jobs(id), grant_id TEXT NOT NULL, owner TEXT NOT NULL,
 due INTEGER NOT NULL, checkpoint TEXT NOT NULL, status TEXT NOT NULL,
 accepted_by TEXT
) STRICT;
