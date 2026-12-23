## ENG-1281: agent-engine no longer calls Google Custom Search (2026-12-23)

Google switches the Custom Search JSON API off in January 2027. #3873 moved the backend to You.com but missed one caller: the browser agent's `search_web` action in `agent-engine/web_agent.py`. That action is deleted, together with `get_google_search_api_key`, `GOOGLE_SEARCH_ENGINE_ID` and the README and `.env.example` setup steps. The browser agent keeps `search_google`, which opens Google in the browser. The "no Google Custom Search" test now covers `agent-engine` as well as `backend/src`.

Takes effect on the VM only after an agent-engine deploy (`agent-engine/deploy/RUNBOOK.md`).
