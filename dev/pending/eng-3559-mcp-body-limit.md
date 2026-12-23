## ENG-3559: POST /mcp takes a full 1 MiB knowledge base file, and says 413 when a request is too large (2026-12-22)

- `/mcp` parsed its body with Express's default limit (100 KB), before the 50 MB parser in `app.ts`. Larger calls got HTTP 500, although `create_knowledge_base_file` and `update_knowledge_base_file_content` promise 1,048,576 bytes.
- Now the credential is checked first and the body parsed after it, up to `MCP_MAX_BODY_BYTES` (six times the file limit, because JSON can write one byte as `\u0022`, plus 256 KB). A bad key gets 401 with none of its body parsed. A request with no Authorization header is still parsed first, at 100 KB, because anonymous discovery depends on the method it names.
- Over the limit: HTTP 413 with a JSON-RPC error that names the limit.
- A test that mocks `apiTools` as `{}` has no size limit on `/mcp` (the constant is missing there); use the real module to test sizes.
