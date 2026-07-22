# icebath-site (B-041) - "Into the Ice"

A scroll-driven cinematic showcase: the first sixty seconds of an ice bath, told
as a pinned full-screen canvas that scrubs through an image sequence as you
scroll (the Apple product-page frame-swap technique), bookended by two live
WebGL water scenes.

## Stack

Vanilla TypeScript + Vite + [Lenis](https://github.com/darkroomengineering/lenis)
smooth scroll + raw WebGL (per `architecture.md` by Rook). Pinning uses a sticky
canvas inside a tall section; the draw loop is imperative
`scrollProgress -> timeline -> drawImage / gl.render`.

## Run

```
npm install
npm run dev -- --host 127.0.0.1 --port 5200
```

Open http://127.0.0.1:5200 . Port 5200 avoids clashes with other dev servers
(5173 NAPLAN, 5190 two-takes).

## Architecture

- `public/frames/{desktop,mobile}/frame_%04d.webp` - the 125-frame sequence
  (desktop 1600px, mobile 1080px). Variant chosen by viewport width (<=768px =
  mobile).
- `public/frames/manifest.json` - the contract: `frameCount`, `fps`, per-beat
  `startFrame`/`endFrame`, `transitionIn`/`transitionOut` (morph vs crossfade),
  and the two callouts.
- `public/webgl/bath-open.jpg` + `bath-close.jpg` - the two live-water bookend
  textures (opening empty bath, closing girl-in-bath; identical framing so the
  loop closes).
- `src/timeline.ts` - turns the manifest beats into scroll phases; `at(g)`
  returns exactly what to draw for any global progress `g`.
- `src/water.ts` - `WaterLayer`: raw-WebGL full-screen quad that renders a bath
  still with a real-time animated shimmer confined to the water region.
- `src/main.ts` - orchestrator: preload/decode frames to `ImageBitmap`, Lenis,
  DPR-capped resize, rAF compositing of the 2D frame layer + WebGL layer.

### Transitions (from the manifest)

- "morph" beats (plunge frames 1..105, eyes-open 106..122) are baked RIFE runs -
  we play straight through them.
- "crossfade" transitions are not baked - `main.ts` alpha-blends the two held
  anchors (frame<->frame, or WebGL<->frame) across the transition scroll range.

### Fallbacks

- Mobile: 1080px frame variant, DPR capped at 1.5.
- `prefers-reduced-motion`: Lenis disabled (native scroll), WebGL shimmer frozen,
  frames snapped to every 4th key pose.
- No WebGL: bookends fall back to drawing the still bath on the 2D canvas.

## Growing / re-exporting

Frames + manifest are produced offline (Iris keyframes -> Kade RIFE + WebP + a
regenerated `manifest.json`). Re-export = drop new frames in and update the
manifest; the frontend follows the manifest beat ranges.

Do NOT deploy yet - local build + self-check only until Misha reviews.
