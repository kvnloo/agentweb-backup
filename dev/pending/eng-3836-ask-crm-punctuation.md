## ENG-3836: ask_crm finds a contact when the name is followed by a question mark (2026-12-26)

- "is anyone at Acme?" answered "No contacts matched the question." for a contact who is in the CRM, because the question mark was searched for too. Punctuation around a word, and a final 's, is now left out. Emails and phone numbers inside a question stay whole.
- The contact with the exact email or phone number comes first, then contacts who match the word after "at" or "from" (else "with" or "of"), then the one who matches the most words. "is anyone at Acme in marketing?" shows Acme before Marketing Partners, and "is Jane at Acme?" shows Jane even when more than ten people at Acme match.
- Words such as "customer", "contact", "sales", "today" and "Inc" are not searched for, unless they come directly after "at", "from", "with" or "of", or after "at the" ("the Sales team"). "Sales", "deals", "active", "today" and "show" also count directly after "is", "our", "named" or "called" ("is our Sales contact a customer?"). A word of three letters must start a word in the contact's data: "Ben" finds Benjamin, "any" no longer finds Tiffany.
- A company whose whole name stands in the question is found even when it is made of such words ("is Sales Inc a customer of ours?"). "our" and "ours" are never searched for.
- A phone number is found with or without its country code: "212 555 9876" finds +1 212 555 9876. When several numbers fit, the one with the fewest added digits comes first.
- Same code for Emma in chat and for `ask_crm` over MCP.
