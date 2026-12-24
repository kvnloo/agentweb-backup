## ENG-3625: a frozen account gets no Zoma report emails (2026-12-23)

The measurement report job and the weekly email job treat an account with `isActive: false` like one that can't be found: nothing is sent, claimed or changed, and the reports go on after an unfreeze.
