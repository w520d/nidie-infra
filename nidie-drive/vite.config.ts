import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: 'dist-app',
    assetsInlineLimit: 100000000,
    chunkSizeWarningLimit: 4096,
  },
});
