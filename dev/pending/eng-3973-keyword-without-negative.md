## ENG-3973: a Google keyword without the negative field needs the approval on Databricks (2026-12-29)

- From Databricks, removing a keyword now needs the user's approval when Google's answer has no `negative` field, or one that isn't true or false. Before, such a keyword counted as a normal one and the agent got the code (`mapGoogleReadRow` in `googleToolkitWrites.ts`; the ENG-3969 test handed over an already read keyword and missed it).
