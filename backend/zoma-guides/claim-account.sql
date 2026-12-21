create table zoma_agent_accounts (
  id text primary key,
  token_hash text not null unique,
  code_hash text not null,
  state text not null check (state in ('unclaimed','claimed','paid')),
  user_id text,
  wrong int not null default 0,
  ip text not null,
  created_at bigint not null,
  expires_at bigint not null
);
create index zoma_agent_accounts_ip on zoma_agent_accounts (ip, created_at);
-- Claim: update ... set state='claimed', user_id=$2 where id=$1 and state='unclaimed' and wrong=$3  (1 row = success)
-- Clean up daily: delete from zoma_agent_accounts where state='unclaimed' and expires_at < $now
