## ENG-3243: navigate_to no longer rejected when destination is omitted (2026-12-06)

Dropped `destination` from navigate_to required args; the handler already defaults to Connected Accounts. Regression test in backend/src/emma/__tests__/navigateTools.contract.test.ts.
