## ENG-3250: narrow-key list_knowledge_bases wording follow-up (2026-12-10)

Text-only follow-up to #4387. The narrow-key `list_knowledge_bases` message no longer says "(the ones it may write)", and the comment above `isNarrowKnowledgeKey` now says writes are checked by owner, not type: a knowledge key lists only its own private knowledge bases but may also write its own public ones by `kb_id`. Matches `backend/docs/skill.md`. No behaviour change.
