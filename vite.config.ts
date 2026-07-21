import { defineConfig } from 'vite';

// Vertical slice for B-041. Static site; frames live in public/frames and are
// served verbatim. Port is set on the CLI (npm run dev -- --port 5200) to avoid
// clashing with other PKA dev servers (5173 NAPLAN, 5190 two-takes).
export default defineConfig({
  server: {
    host: '127.0.0.1',
  },
});
