## ENG-3658: a Meta or Google change whose answer is cut off is UNCONFIRMED (2026-12-24)

When the connection drops or stalls halfway through an answer, axios throws an error that carries the status that already arrived, 200, and Meta's SDK throws its own TypeError ("reading 'error'"). Zoma's write tools took both for a refusal and said nothing was changed. They now answer UNCONFIRMED and say to check before retrying. A failed call with a 2xx status always means a cut-off answer (`isCutOffStatus`).
