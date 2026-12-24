import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
const privateData = ['**/server/data/**', '**/browser-profiles/**']

const MEDIA_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.drawio': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.vtt': 'text/vtt',
  '.wav': 'audio/wav',
};

function parseByteRange(rangeHeader: string | undefined, fileSize: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!rangeHeader) return null;
  const raw = rangeHeader.trim();
  if (!raw.toLowerCase().startsWith('bytes=')) return null;
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(',')) return null;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return null;
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();
  if (fileSize <= 0) return 'unsatisfiable';
  if (!startStr) {
    if (!/^\d+$/.test(endStr)) return null;
    const suffix = Number(endStr);
    if (suffix <= 0) return 'unsatisfiable';
    return { start: Math.max(0, fileSize - suffix), end: fileSize - 1 };
  }
  if (!/^\d+$/.test(startStr)) return null;
  const start = Number(startStr);
  if (start >= fileSize) return 'unsatisfiable';
  if (!endStr) return { start, end: fileSize - 1 };
  if (!/^\d+$/.test(endStr)) return null;
  const end = Number(endStr);
  if (end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, fileSize - 1) };
}

function serveDynamicMediaPlugin(): Plugin {
  return {
    name: 'serve-dynamic-content-media',
    configureServer(server) {
      const mediaRoot = path.resolve(server.config.publicDir, 'content', '_media');
      server.middlewares.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.url) return next();
        const urlPath = decodeURIComponent(req.url.split('?', 1)[0]);
        if (!urlPath.startsWith('/content/_media/')) return next();
        const rel = urlPath.slice('/content/_media/'.length);
        if (!rel || rel.includes('..') || rel.includes('\\')) return next();
        const filePath = path.resolve(mediaRoot, rel);
        if (!filePath.startsWith(mediaRoot + path.sep)) return next();
        try {
          const stat = fs.statSync(filePath);
          if (!stat.isFile()) return next();
          const ext = path.extname(filePath).toLowerCase();
          const contentType = MEDIA_MIME[ext] || 'application/octet-stream';
          const rangeHeader = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
          const parsedRange = parseByteRange(rangeHeader, stat.size);

          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Cache-Control', 'no-cache');

          if (parsedRange === 'unsatisfiable') {
            res.statusCode = 416;
            res.setHeader('Content-Range', `bytes */${stat.size}`);
            res.setHeader('Content-Length', '0');
            res.end();
            return;
          }

          if (parsedRange) {
            const { start, end } = parsedRange;
            res.statusCode = 206;
            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
          }

          res.statusCode = 200;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Length', String(stat.size));
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(filePath).pipe(res);
          return;
        } catch {
          return next();
        }
      });
    },
  };
}

const VENDOR_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.drawio': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

function vendorDrawioPlugin(): Plugin {
  const drawioRoot = path.resolve(process.cwd(), '.tools', 'drawio-webapp');
  let outDir = path.resolve(process.cwd(), 'dist');

  return {
    name: 'vendor-drawio-offline',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.url) return next();
        const urlPath = decodeURIComponent(req.url.split('?', 1)[0]);
        if (urlPath !== '/vendor/drawio' && !urlPath.startsWith('/vendor/drawio/')) return next();
        if (!fs.existsSync(drawioRoot)) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Offline draw.io assets not prepared. Run: npm run prepare:drawio');
          return;
        }
        let rel = urlPath === '/vendor/drawio' ? 'index.html' : urlPath.slice('/vendor/drawio/'.length);
        if (!rel || rel.endsWith('/')) rel = `${rel}index.html`;
        if (rel.includes('..') || rel.includes('\\')) return next();
        const filePath = path.resolve(drawioRoot, rel);
        if (!filePath.startsWith(drawioRoot + path.sep)) return next();
        try {
          const stat = fs.statSync(filePath);
          if (!stat.isFile()) return next();
          const ext = path.extname(filePath).toLowerCase();
          res.statusCode = 200;
          res.setHeader('Content-Type', VENDOR_MIME[ext] || 'application/octet-stream');
          res.setHeader('Content-Length', String(stat.size));
          res.setHeader('Cache-Control', 'public, max-age=3600');
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(filePath).pipe(res);
          return;
        } catch {
          return next();
        }
      });
    },
    writeBundle() {
      if (!fs.existsSync(path.join(drawioRoot, 'index.html'))) {
        this.error('Offline draw.io webapp missing at .tools/drawio-webapp. Run `npm run prepare:drawio` first.');
        return;
      }
      const targetDir = path.join(outDir, 'vendor', 'drawio');
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      fs.cpSync(drawioRoot, targetDir, { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [vue(), serveDynamicMediaPlugin(), vendorDrawioPlugin()],
  build: {
    copyPublicDir: process.env.LEARNING_ANDROID_BUILD !== "1" && process.env.LEARNING_DESKTOP_BUILD !== "1",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-vue', test: /node_modules[\\/](?:@vue|vue)[\\/]/, priority: 30 },
            { name: 'vendor-katex', test: /node_modules[\\/]katex[\\/]/, priority: 30 },
            { name: 'vendor-highlight', test: /node_modules[\\/]highlight\.js[\\/]/, priority: 30 },
            { name: 'vendor-codemirror-view', test: /node_modules[\\/]@codemirror[\\/]view[\\/]/, priority: 30 },
            { name: 'vendor-codemirror-core', test: /node_modules[\\/]@codemirror[\\/](?:state|commands|language|autocomplete|search|lint)[\\/]/, priority: 25 },
            { name: 'vendor-lezer', test: /node_modules[\\/]@lezer[\\/]/, priority: 20 },
            { name: 'vendor-codemirror-langs', test: /node_modules[\\/]@codemirror[\\/]lang-/, priority: 15 },
            { name: 'vendor-prosemirror', test: /node_modules[\\/](?:prosemirror-|@tiptap[\\/]pm|orderedmap|rope-sequence|w3c-keyname|linkifyjs)/, priority: 30 },
            { name: 'vendor-tiptap', test: /node_modules[\\/]@tiptap[\\/]/, priority: 25 },
          ],
        },
      },
    },
  },
  server: {
    port: 5178,
    proxy: { '/api': 'http://127.0.0.1:8787' },
    // Vite replaces its default deny list when a project supplies one.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', ...privateData] },
    watch: { ignored: privateData },
  },
})
