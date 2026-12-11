import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Frontend is hosted by Workers Static Assets (dist-app/), no longer
// inlined into the Worker bundle.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist-app',
    assetsInlineLimit: 4096,
    chunkSizeWarningLimit: 4096,
  },
});
