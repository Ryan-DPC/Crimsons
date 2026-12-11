# CRIMSONS brand

Selected logo: **E5 — Ribbon Flame** (three overlapping ribbons forming an abstract flame).

| File | Usage |
| --- | --- |
| `crimsons-mark.svg` | Mark alone, square viewBox, transparent (in-app UI) |
| `crimsons-favicon.svg` | 32px-optimized mark (desktop webview + store favicon) |
| `crimsons-app-icon.svg` | 1024 app icon: mark on dark rounded square, ~8% safe margin |
| `crimsons-wordmark-dark.svg` | Mark + wordmark for dark backgrounds |

## Palette

| Token | Hex |
| --- | --- |
| Crimson deep | `#5C0E18` |
| Crimson | `#C81E36` |
| Crimson bright | `#E8344A` |
| Highlight | `#FFA0AA` |
| Surface dark | `#0E0E11` |

## Regenerating the native app icons

```sh
cd tools/icon-gen && npm install && node render-app-icon.mjs
cd ../../crimson && npx tauri icon app-icon.png
```

Then reset `src-tauri/icons/android/values/ic_launcher_background.xml` to `#0E0E11`.
