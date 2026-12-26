## ENG-3836: ask_crm finds a contact when the name is followed by a question mark (2026-12-26)

- "is anyone at Acme?" answered "No contacts matched the question." for a contact who is in the CRM, because the question mark was searched for too. Punctuation around a word, and a final 's, is now left out. Emails and phone numbers inside a question stay whole.
- The contact who matches the most words comes first, so "is Jane at Acme?" shows Jane even when more than ten people at Acme match.
- Words such as "customer", "contact", "sales", "today" and "Inc" are not searched for, unless they come directly after "at", "from", "with" or "of". A word of three letters must start a word in the contact's data: "Ben" finds Benjamin, "any" no longer finds Tiffany.
- Same code for Emma in chat and for `ask_crm` over MCP.
