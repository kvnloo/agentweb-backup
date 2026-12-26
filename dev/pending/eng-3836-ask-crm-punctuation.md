## ENG-3836: ask_crm finds a contact when the name is followed by a question mark (2026-12-26)

- "is anyone at Acme?" answered "No contacts matched the question." for a contact who is in the CRM, because the question mark was searched for too. Punctuation around a word, and a final 's, is now left out. Emails and phone numbers inside a question stay whole.
- Words such as "customer", "deal" or "today" in the question are no longer searched for as a name.
- Same code for Emma in chat and for `ask_crm` over MCP.
