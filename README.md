# icebath-site (B-041)

Interactive icebath showcase website. This repo currently holds the **vertical
slice**: a proof of the signature scroll interaction - a pinned full-screen
`<canvas>` that scrubs through an image sequence as you scroll (the Apple
product-page frame-swap technique).

## Stack

Vanilla TypeScript + Vite + [Lenis](https://github.com/darkroomengineering/lenis)
smooth scroll (per `architecture.md` by Rook). Pinning is done with a sticky
canvas inside a tall section (no GSAP dependency needed for the slice; the draw
loop is imperative `scrollProgress -> frameIndex -> drawImage`).

## Run

```
npm install
npm run dev -- --host 127.0.0.1 --port 5200
```

Open http://127.0.0.1:5200 . Port 5200 avoids clashes with other PKA dev
servers (5173 NAPLAN, 5190 two-takes).

## How it works

- `public/frames/` holds the frame sequence + `manifest.json` (frameCount, path
  template, beats/callouts).
- `src/main.ts` preloads/decodes every frame to an `ImageBitmap`, maps scroll
  progress across the `.scene` section to a frame index, and `drawImage`s the
  matching frame on a `requestAnimationFrame` loop. Cover-fit math + DPR-aware
  resize handling included.
- Intro/outro spacers make the pin start/end obvious.

## Growing into the full site

The frames here are **placeholders** (the feasibility-spike interpolated
underwater sequence, 17 frames). To extend: drop in the real WebP sequence and
update `manifest.json` (`frameCount` + `path`). Nothing in the draw loop
changes - more frames = a longer array.
