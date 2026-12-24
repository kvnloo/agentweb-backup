## ENG-3671: Meta says "missing permissions" for a wrong ID too (2026-12-24)

Meta answers an ID it can't load with one text (code 100, subcode 33): "Object with ID ... does not exist, cannot be loaded due to missing permissions, ...". `zomaNextStep.ts` matched the word "permission" and told the agent that no field was wrong. It now says to correct the field, except for an ad account ID (`act_...`), which comes from the connection.
