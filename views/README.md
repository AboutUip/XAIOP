# XAIOP site (`views/`)

Official landing page for XAIOP — **React 19 + TypeScript + Vite**, dark mode only.

## Run

```bash
cd views
npm install
npm run dev        # → http://127.0.0.1:5173/
npm run build      # tsc --noEmit && vite build
npm run preview    # → http://127.0.0.1:4173/
```

## Layout

| Path | Role |
| --- | --- |
| `src/components/` | one file per section: `Hero`, `WhySection`, `Playground`, `NotSection`, `ProtocolSection`, `SdkSection`, `ScenariosSection`, `VersionsSection`, `ResearchSection`, `FinalCta`, `Footer`, `Nav`, `Backdrop`, `Reveal` |
| `src/i18n/` | `content.ts` holds the Chinese and English copy; `LocaleContext.tsx` resolves and persists the locale |
| `src/lib/wire.ts` | feeds complete lines into the published parser and snapshots at every `.` phase boundary |
| `src/data/` | 0.8.0 operator table, SDK install snippets, playground presets, outbound links |
| `src/styles/` | `tokens.css` (design tokens) · `base.css` (reset, type, primitives) · `app.css` (sections) |

## Notes

- The hero demo feeds UTF-8 **bytes** into the published byte-level parser (`XaiopByteParser`, `mode: 'addressable'`) from `@xuan0104/xaiop/core`; the playground uses the line-based `LiveXaiopParser` from the same entry. Both are isomorphic — no Node I/O. The JSON on screen is really materialized in the browser, nothing is mocked, and parse errors are shown as-is (the protocol forbids silent repair).
- The hero demo is a **read-only, always-visible** panel: it sits on its hero slot, glides to a docked corner as the page scrolls, never shows scrollbars (content auto-scrolls to the newest line) and resizes fluidly. Its wire exercises control operators too — exact-path modify, index delete and the 0.8.0 rename — not only construction.
- There is **no backend**: no API, no server-side rendering, no runtime network calls. The only requests a page makes are for its own static assets.
- Dark mode only: there is no theme toggle and no light stylesheet.
- This package no longer serves a docs browser. `docs/` is plain Markdown and is read on GitHub.
- Locale follows `navigator.language`, is switchable in the nav, and is stored in `localStorage` under `xaiop-site-locale`.
- Every fact on the page (protocol 0.8.0 Frozen, SDK 0.19.0, operator set, install commands) comes from the repository docs; update `src/data/` and `src/i18n/content.ts` together when a release lands.

## Deploy to GitHub Pages

`vite.config.ts` sets `base: './'`, so every asset URL is relative and the build works at a domain root **and** under a repository sub-path (`https://<user>.github.io/<repo>/`). `public/.nojekyll` is copied into `dist/` so GitHub Pages serves the build verbatim.

```bash
cd views
npm run build     # → views/dist
```

Publish the contents of `views/dist` (a GitHub Actions workflow that uploads `views/dist`, or a `gh-pages` branch). Nothing else is required — no server, no environment variables.
