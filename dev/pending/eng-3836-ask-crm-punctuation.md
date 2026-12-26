## ENG-3836: ask_crm finds a contact when the name is followed by a question mark (2026-12-26)

- "is anyone at Acme?" answered "No contacts matched the question." for a contact who is in the CRM, because the question mark was searched for too. Punctuation around a word, and a final 's, is now left out. Emails and phone numbers inside a question stay whole.
- The contact who matches the most words comes first, so "is Jane at Acme?" shows Jane even when more than ten people at Acme match.
- A last word such as "customer" or "today" is part of the question and is not searched for as a name.
- Same code for Emma in chat and for `ask_crm` over MCP.
