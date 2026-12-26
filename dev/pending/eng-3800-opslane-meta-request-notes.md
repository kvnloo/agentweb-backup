## ENG-3800: Opslane notes: recorded Meta paths have no API version (2026-12-26)

`opslane.yml` now tells Opslane's tester two things about the Meta requests it records: the paths leave out the
API version, so a check on the version can't be done there, and nested values such as `lookalike_spec` arrive as
JSON text. Both led to a failure on a correct PR (#4996 in run 3704, #4995 in run 3703). The old note gave an
example path with a version in it.
