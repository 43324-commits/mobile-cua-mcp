# Contributing to `mobile-cua-mcp`

## Guidelines

1. Keep the Node.js broker and MCP stdio server **zero external npm dependencies** (`node >= 22`).
2. Preserve dual-role taint isolation (`--role=control` vs `--role=perception`) and fail-closed defaults on unknown device state.
3. Run both Node.js and Python tests before submitting a PR:

```bash
npm test
python -m unittest discover -s python/tests
```

4. Never include real device serials, tokens, or personal screenshots in tests or fixtures.
