## ENG-3568: image results name the model that made the image (2026-12-23)

When a request or the admin default still names a retired Gemini preview id, `generate_image` calls Google with the current id (#4527) but the result, the human review summary and the creative lineage record still named the old one. They now name the current id. The image and its cost were already right. Old records are not changed.
