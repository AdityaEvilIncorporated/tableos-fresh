import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Test and CI shells set NODE_ENV=test, but a build must always ship React's production code:
// the development build is about twice the size and slower on the till and the QR page.
if (process.argv.includes('build')) process.env.NODE_ENV = 'production';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist/web', emptyOutDir: true },
  server: { proxy: { '/api': 'http://localhost:3000', '/health': 'http://localhost:3000' } },
});
