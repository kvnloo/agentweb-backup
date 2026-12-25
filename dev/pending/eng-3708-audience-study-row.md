## ENG-3708: audience and split-test checks leave a failed-call row when Meta sends no list (2026-12-25)

ENG-3543 made these two checks refuse on an answer without a list, but with a plain error, so the call was never recorded.
Both now carry `invalid_output`, like the other Meta reads (ENG-3706). The audience list throws an error with
`status: 200` because its four callers word the refusal themselves and take the reason from `metaFailureReason`.
