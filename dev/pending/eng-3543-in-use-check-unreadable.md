## ENG-3543: Zoma delete checks no longer take an unreadable Meta answer for "not in use" (2026-12-22)

Before a delete, Zoma asks Meta whether active ads use the product set, catalog or audience, and before a split test whether a campaign is already in a study. A Meta answer with no list in it was read as an empty list, so the check passed. It now gives the error the tool already gives when a read fails. The same answer after a catalog or feed delete is reported as UNCONFIRMED instead of confirmed.

A real empty list is unchanged.
