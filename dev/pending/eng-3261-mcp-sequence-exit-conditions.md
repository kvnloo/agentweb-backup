## ENG-3261: MCP manage_crm_sequence accepts exit_conditions; create defaults to exit on email reply (2026-12-09)

`manage_crm_sequence` create/update now take `exit_conditions` {on_email_engagement, on_linkedin_reply}. Create defaults onEmailEngagement to [replied] unless the caller sends a list (empty list = opt out). Update writes only what is sent. Reply exits still fire only for Resend sending domains (dripSequenceWorker).
