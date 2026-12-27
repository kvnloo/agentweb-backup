## ENG-3874: ask_crm reads both ways of writing an accent (2026-12-27)

"É" can be one character or an E followed by an accent character (U+0301), which
is how macOS writes file names. The two don't compare as equal. Compare text a
person typed only after `normalize('NFC')` on both sides; `askCrmService.ts` now
does. Other CRM searches were not checked.

When a phone number in a question is followed by another number ("2125557391 2nd
floor"), groups are left out from its end until it belongs to a contact.

`ask_crm` reads up to 500 leads. Until now it stopped after the first 200 of
each list, so a list of 206 lost six even when nothing else was in the CRM. It
now reads 200 of every list first, then the rest of the big ones.
