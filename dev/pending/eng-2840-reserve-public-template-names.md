## ENG-2840: `create_html_template` over MCP refuses a public template's name (2026-12-02)

- `create_html_template` over MCP (`POST /api/emma/new-html-template`) refused a name only when the caller's OWN list already used it.
  A name used by one of AgentWeb's public templates (`templates_public`) went through, and `list_html_templates` then showed both: a model
  that picks a template by name could take the new one for the public one. Found by a live check on production.
- Now that name is refused too, with 409 and before any model call. A failed read of the public setting is a failure (500). A stored
  public value that is not a list shows no public templates anyway, so the save goes on and a warning is logged. Both name checks of this
  path compare names as a reader sees them: compatibility forms folded, invisible characters and a dot written above i or j dropped, runs
  of space as one, case ignored.
- Not covered: letters of another alphabet that merely look alike; and Emma's own save (portal, chat, and a turn an outside agent sends
  her), which is unchanged. Templates already saved under such a name are not touched.
- Also corrects the 17:16 to 17:18 UTC timing in the note for the long-Emma-turn change.
