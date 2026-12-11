import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const apiPort = intEnv('API_PORT', 3000);

export default defineConfig({
  plugins: [react()],
  server: {
    port: intEnv('VITE_PORT', 5173),
    strictPort: false,
    proxy: {
      '/api': {
        target: `http://localhost:${String(apiPort)}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist/client',
  },
});
