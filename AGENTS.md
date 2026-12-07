# Working on Ink Pages

Use [PROJECT.md](PROJECT.md) when reproducing the plugin or changing page anchoring, pairing, storage, preview, or synchronization. It defines the geometry, protocol, recovery behavior and acceptance cases. [README.md](README.md) follows the user workflow.

## Code boundaries

- Keep host-only Zotero, PDF.js and Mozilla calls in `addon/reader.js`, `addon/bridge.js` and `addon/bootstrap.js`. The browser editor in `addon/web/` runs inside both a sandboxed frame and a tablet browser on plain HTTP. Check both modes when changing input, layout or transport.
- Keep page coordinates independent of screen size. Persist the owner at pen-down and render every visible part of the stroke, including across a page seam. Include existing format-1 pages and strokes made before scroll calibration in compatibility checks.
- All edits go through `InkStore.submit`. Preserve per-client undo, idempotent request IDs, atomic saves and acknowledgement after persistence. The paired PDF endpoint must validate the session and the active attachment before returning page pixels.
- Use a disposable profile, synthetic PDF and temporary storage for integration tests. Publish original demo material and review the final image pixels and metadata for usernames, network details and QR credentials.

## Verification and release

Run `node --test tests/*.test.cjs` with Chrome available (`CHROME_BIN` can select Chromium). A skipped browser suite leaves page alignment unverified. Build with `python3 tools/package.py`, then run `(cd dist && sha256sum -c SHA256SUMS)`. For changes to reader internals or PDF rendering, exercise the built XPI in Zotero 10 as well.

For a release, keep the plugin ID stable. Update the manifest version, tag the matching commit as `v<version>`, and attach the matching XPI, `updates.json` and `SHA256SUMS` to the GitHub Release. The public update URL follows the latest stable release. Check the published checksum against a clean checkout. Review [THIRD_PARTY.md](THIRD_PARTY.md) when adding code, runtime assets or demo material.
