## ENG-3223: LinkedIn marketing tool returns valid actions on unknown action (2026-12-01)

`call_linkedin_marketing_api` no longer throws on an unsupported entity/action pair (e.g. INMAIL/GET); it returns `{success:false, error}` listing the valid actions so the model self-corrects (adsCrmApis convention).
