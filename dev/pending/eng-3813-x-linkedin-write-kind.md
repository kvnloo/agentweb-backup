## ENG-3813: the Zoma scoreboard counts X and LinkedIn go-lives and pauses as such (2026-12-26)

- X and LinkedIn turn delivery on and off with the actions ACTIVATE and PAUSE. `classifyZomaWrite` now reads them as approve and pause; before, both were counted as an edit. Rows recorded earlier are read the same way.
- `goLiveApprovalsAwaitingProof` counts only Meta and Google (YouTube included), the platforms the first-ad check can read.
