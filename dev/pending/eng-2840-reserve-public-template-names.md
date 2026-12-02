## ENG-2840: an outside agent cannot save a template under a public template's name (2026-12-02)

- `create_html_template` over MCP (`POST /api/emma/new-html-template`) refused a name only when the caller's OWN list already used it.
  A name used by one of AgentWeb's public templates (`templates_public`) went through, and `list_html_templates` then showed both: a model
  that picks a template by name could take the new one for the public one. Found by a live check on production.
- Now that name is refused too (ignoring case and surrounding spaces), with 409 and before any model call. An unreadable public list is a
  failure (500), like an unreadable own list.
- Emma's own save, in the portal and in chat, is unchanged. Templates already saved under such a name are not touched.
- Also corrects the 17:16 to 17:18 UTC timing in the note for the long-Emma-turn change.
