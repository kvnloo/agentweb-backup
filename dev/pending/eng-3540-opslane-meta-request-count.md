## ENG-3540: Opslane is told how to count Meta requests (2026-12-22)

Opslane failed #4695 and #4078 because `GET /__twin/requests?contains=...` on its Meta stand-in returned 0, while the app's answer in the same recording showed the read had happened. Why the search misses them is not known; it is Opslane's code.

`opslane.yml` now tells the tester to read the unfiltered list and match the path itself, and to report the count as not testable if that list is empty too. The merge gate is unchanged.
