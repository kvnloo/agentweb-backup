## ENG-3548: Zoma no longer confirms an event source disconnect it could not check (2026-12-22)

After `meta_event_source_disconnect`, Zoma reads the catalog's event sources to check that the pixel is gone. A Meta answer with no list in it was read as an empty list, so the disconnect was reported as confirmed. It is now reported as UNCONFIRMED. The same answer before a connect or disconnect stops the tool before it writes, and `meta_event_source_get` gives an error instead of an empty list.

A real empty list is unchanged. Unreadable catalog diagnostics are still ignored in `meta_event_source_get_recommendations`.
