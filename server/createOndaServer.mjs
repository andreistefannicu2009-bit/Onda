import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createTidarrBridge } from './tidarrBridge.mjs';
import { createUpnpManager } from './upnpManager.mjs';
import { createRecommendationEngine } from './recommendationEngine.mjs';
import { createLyricsManager } from './lyricsManager.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
};

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startOndaServer({
  distDir,
  dataDir,
  host = '127.0.0.1',
  preferredPort = 4179,
  allowFallbackPort = false,
} = {}) {
  const resolvedDist = path.resolve(distDir);
  const resolvedData = path.resolve(dataDir);
  const bridge = createTidarrBridge({ rootDir: resolvedData });
  const upnp = createUpnpManager({ dataDir: resolvedData, tidarrBridge: bridge });
  const recommender = createRecommendationEngine({ dataDir: resolvedData, tidarrBridge: bridge });
  const lyrics = createLyricsManager({ dataDir: resolvedData, tidarrBridge: bridge });

  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/api/lyrics') {
        const handled = await lyrics.handleRequest(req, res);
        if (handled) return;
      }
      if (urlPath.startsWith('/api/upnp/')) {
        const handled = await upnp.handleRequest(req, res);
        if (handled) return;
      }
      if (urlPath.startsWith('/api/recommend/')) {
        const handled = await recommender.handleRequest(req, res);
        if (handled) return;
      }
      if (urlPath.startsWith('/api/')) {
        const handled = await bridge.handleRequest(req, res);
        if (handled) return;
      }

      let decoded = '/';
      try {
        decoded = decodeURIComponent(urlPath);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      const safePath = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
      let filePath = path.join(resolvedDist, safePath === '/' || safePath === '\\' ? 'index.html' : safePath);

      const distPrefix = resolvedDist.endsWith(path.sep) ? resolvedDist : resolvedDist + path.sep;
      const outside =
        process.platform === 'win32'
          ? filePath.toLowerCase() !== resolvedDist.toLowerCase() &&
            !filePath.toLowerCase().startsWith(distPrefix.toLowerCase())
          : filePath !== resolvedDist && !filePath.startsWith(distPrefix);

      if (outside) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let data;
      let servedPath = filePath;
      try {
        data = await fsp.readFile(filePath);
      } catch {
        servedPath = path.join(resolvedDist, 'index.html');
        try {
          data = await fsp.readFile(servedPath);
        } catch {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Build not found. Run npm run build first.');
          return;
        }
      }

      const ext = path.extname(servedPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
        'Content-Length': data.length,
      });
      res.end(data);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal Server Error');
    }
  });

  const candidates = allowFallbackPort
    ? [preferredPort, 4180, 4181, 4182, 4183, 4184, 4185, 4186, 4187, 4188, 4189, 0]
    : [preferredPort];

  server.on('upgrade', (req, socket, head) => {
    if (!upnp.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });

  let boundPort = null;
  let lastErr = null;
  for (const port of candidates) {
    try {
      boundPort = await listenOnce(server, port, host);
      break;
    } catch (err) {
      lastErr = err;
      if (!allowFallbackPort || err?.code !== 'EADDRINUSE') {
        bridge.dispose();
        throw err;
      }
    }
  }

  if (boundPort === null) {
    bridge.dispose();
    throw lastErr || new Error('Could not bind Onda server port.');
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    recommender.dispose();
    lyrics.dispose();
    bridge.dispose();
    await upnp.dispose();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
        server.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  };

  return {
    server,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    bridge,
    upnp,
    close,
  };
}
