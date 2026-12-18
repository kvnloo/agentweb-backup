## ENG-3286: Lemlist replies get the same alert as Smartlead replies (2026-12-14)

- A reply that comes back through Lemlist now sends the plain-language email (subject `A new lead "<name>" replied to your campaign`, the person's own words quoted, time with its zone) and the same sentence on Slack and WhatsApp, instead of the generic `Lead list alert: email.received`.
- When Lemlist's notice carries no text, the words are read from the contact's thread. Quoted email is left out. Nothing of the reply is stored on the contact.
