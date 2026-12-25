## ENG-3743: A Meta targeting change is no longer a MISMATCH because of an interest's name (2026-12-25)

After a targeting change, Zoma compared the names of interests, places and audiences too. Meta answers with its own name for an id ("Digital marketing" for "Digital marketing (marketing)"), so a change that worked was reported as `MISMATCH`. Items matched by id or key are now compared without their name. A missing, extra or different id is still a `MISMATCH`.
