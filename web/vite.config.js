import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

// The demo runs the server's own src/orders.ts. Only its two connections to the
// outside world are swapped: Postgres over TCP, and RabbitMQ.
const swap = {
  name: 'browser-connections',
  enforce: 'pre',
  resolveId(source, importer) {
    if (!importer?.startsWith(here('../src/'))) return;
    if (source === './db.ts') return here('./src/db.ts');
    if (source === './queue.ts') return here('./src/queue.ts');
  },
};

export default defineConfig({
  base: '/ticketrush/',
  plugins: [swap],
  server: { fs: { allow: ['..'] } },
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  build: { target: 'es2022' },
});
