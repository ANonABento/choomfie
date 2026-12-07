# Testing Choomfie

Install the workspace dependencies with `bun install --frozen-lockfile`. Run these commands from the repo root to match CI.

```bash
bun run type-check
bun run lint
bun test
```

`bun run test` and `bun run test:all` both run `bun test`. Bun discovers tests across `packages/` and `plugins/`, including suites next to the code they exercise.

CI fetches Git history so the Waymond test can compare its tool scripts with the pinned commit. Local shallow checkouts skip that comparison if the commit is missing.

## Run a focused suite

```bash
bun test packages/core/test/
bun test packages/core/test/worker-host.test.ts
bun test plugins/voice/pipeline/
```

The Bun preload in `bunfig.toml` points `CHOOMFIE_DATA_DIR` at a temporary directory before test modules load. Tests that write state should create and clean up their own temporary fixtures. Use in-memory SQLite for tests that only need database behavior, and a temporary on-disk database for tests that need persistence across connections or processes. Restore modified environment variables and close servers, workers, and databases in teardown so tests can run independently and as part of the full suite.

## Optional checks

- The media conversion test in `packages/core/test/media-fit.test.ts` needs `ffmpeg` with the `libx264` encoder available.
- Set `LOCHARA_E2E` to a local Lochara checkout to run its end-to-end test. The test invokes the checkout's `./lochara` executable.
- The Gemini Live smoke test makes a real provider connection. Set `GEMINI_API_KEY` in your environment, then run the command below. Set `GEMINI_LIVE_MODEL` if you need to override the default model. The fake-socket tests run without credentials.

```bash
LOCHARA_E2E=~/lochara bun test packages/core/test/lochara-e2e.test.ts
GEMINI_LIVE_SMOKE=1 bun test plugins/voice/providers/gemini/live.test.ts
```
