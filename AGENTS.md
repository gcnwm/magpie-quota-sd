# magpie-quota-sd

Stream Deck plugin (`dev.s2m.magpie-quota-sd`) that shows magpie's usage readings from
`GET /v1/magpie/quotas?kept=1` on the local gateway (default `http://127.0.0.1:3425`).

- Package manager: pnpm. SDK: `@elgato/streamdeck` v3 (docs in `node_modules/@elgato/streamdeck/docs`).
- `pnpm typecheck` / `pnpm test` / `pnpm build` (rollup → `dev.s2m.magpie-quota-sd.sdPlugin/bin/plugin.js`)
- `pnpm sd:validate`, `pnpm sd:link` (once), `pnpm sd:pack` (→ `dist/*.streamDeckPlugin`)
- `pnpm watch` rebuilds and restarts the plugin in Stream Deck.
- Scripts are prefixed `sd:` because `pnpm link` / `pnpm pack` are pnpm built-ins.
- Keep TypeScript on 5.x: `@rollup/plugin-typescript` needs the JS compiler API.
- The build also writes `bin/THIRD_PARTY_NOTICES.txt` from the packages in the bundle (terser drops licence comments).
- Manifest `SDKVersion` is 3 (DRM on Marketplace): never read the manifest or write into the `.sdPlugin` folder at runtime.
- Marketplace text lives in `marketplace/listing.md`; follow Elgato's plugin guidelines (`showAlert` on failure, no
  copyright or donation links in the property inspector).
- CI (`.github/workflows/build.yml`) typechecks, tests, builds, validates and packs on every push and PR. To release:
  bump `Version` in the manifest (`X.Y.Z.0`) and `version` in package.json, commit, push, then push an annotated
  tag `vX.Y.Z` whose message body is the release notes; CI checks the tag against the manifest and publishes the
  GitHub release with the installer.
- Plugin log: `%APPDATA%/Elgato/StreamDeck/logs/dev.s2m.magpie-quota-sd0.log`.
- Rendering is SVG built in `src/render.ts`: one `Face` model painted as a 144×144 key or a 200×100 dial
  canvas (`layouts/usage.json`, a single `full-canvas` pixmap), both modelled on Elgato's Codex plugin.
  Preview by rendering to files and converting with `magick`.
