import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOndaServer } from './server/createOndaServer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 4179);

try {
  const handle = await startOndaServer({
    distDir: path.join(__dirname, 'dist'),
    dataDir: __dirname,
    host: HOST,
    preferredPort: PORT,
    allowFallbackPort: false,
  });

  console.log(`Onda listening at ${handle.url}`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
} catch (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.log(`Onda is already running at http://${HOST}:${PORT}`);
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
}
