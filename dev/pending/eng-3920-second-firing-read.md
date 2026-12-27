## ENG-3920: A pixel is called not firing only after two empty stats answers (2026-12-27)

- When a pixel's `last_fired_time` is old, Zoma counts its events of the last 24 hours. Meta sometimes answers with none although there were some, and `meta_event_source_get_health` and `meta_event_source_get_recommendations` then called a firing pixel not firing. An empty answer is now read once more. The texts are the same.
