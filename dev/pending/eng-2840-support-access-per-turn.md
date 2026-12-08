## ENG-2840: support access is per turn, not per chat (2026-12-09)

A chat opened through support access (or the admin Slack channel, or a work item started by support) is also the
customer's own chat. Support access now applies to a turn only when whoever started that turn has it: the support
request itself, a message from the admin Slack channel, a work item started by support, and the automatic follow-ups of
those. It is no longer read from the stored chat. Admin tools are listed only for turns with admin access.

If a server-side path should act for support, pass `isDelegatedAccess` to `generateSessionResponse`. Never derive it
from `session.delegateInfo` alone.

A turn without admin access also does not read back earlier turns in which an admin tool ran (chat, sidebar, voice,
share link): use `omitAdminTurns` wherever stored history is handed to a model. The Emma sidebar runs tools itself,
so it checks admin access there too.

Limit: only the turns that ran an admin tool are left out. A later turn in which support repeats or summarises the
result stays readable.
