# Lurk website

Marketing site for [Lurk](..), the browser extension that hides Seen, story views and typing.
Static, three pages (home, privacy policy, terms), built with Vite. No analytics, no cookies, fonts
self-hosted.

```sh
pnpm install
pnpm dev        # local server with reload
pnpm check      # typecheck + production build
pnpm build      # site/dist/ (on a push to main, ../.github/workflows/pages.yml publishes it to GitHub Pages)
```

On each extension release, update `src/release.ts`: each store's `state: "live"` and
`url` once its listing is public, and put the same link in `index.html` (its "Get Lurk" row and hero
button); `../tests/classes.test.ts` fails while the two differ. A phone or tablet gets "Send link to a
computer" instead of the install buttons.

The privacy policy (`privacy.html`) describes what the extension stores and why it needs each
permission; keep it in step with `../manifest.json`. The version shown in the footer is read from that manifest.

Licence: MIT, see [../LICENSE](../LICENSE).
