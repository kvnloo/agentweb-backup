## ENG-3915: the learning phase read includes archived ad sets with include_inactive (2026-12-27)

Meta's ad set list leaves archived ad sets out unless a status filter asks for them. `meta_learning_phase` with `include_inactive: true` sent no filter, so it never returned them, although its argument text says it does. It now names every status except DELETED.
