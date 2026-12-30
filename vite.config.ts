import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import drawioRequired from './scripts/drawio-required.json' with { type: 'json' };

const projectRoot = fileURLToPath(new URL('.', import.meta.url))
const privateData = ['**/server/data/**', '**/browser-profiles/**']
const watchIgnored = [
  ...privateData,
  '**/public/content/**',
  '**/android/**',
  '**/dist/**',
  '**/dist-portable/**',
  '**/dist-sidecar/**',
  '**/src-tauri/target/**',
  '**/.tools/**',
]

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
  const drawioRoot = path.resolve(projectRoot, '.tools', 'drawio-webapp');
  let outDir = path.resolve(projectRoot, 'dist');

  const ready = () => drawioRequired
    .every(file => {
      const stat = fs.statSync(path.join(drawioRoot, file), { throwIfNoEntry: false })
      return stat?.isFile() && stat.size > 0
    })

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
        if (['/vendor/drawio', '/vendor/drawio/', '/vendor/drawio/index.html'].includes(urlPath) && !ready()) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('离线图表编辑器资源尚未就绪，请稍后重试。');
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
          res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : 'public, max-age=3600');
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
      if (!ready()) {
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

function copyStaticAssetsPlugin(): Plugin {
  const staticAssetsRoot = path.resolve(projectRoot, 'public', 'assets');
  let outDir = path.resolve(projectRoot, 'dist');
  let copyPublicDir = true;

  return {
    name: 'copy-static-public-assets',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      copyPublicDir = config.build.copyPublicDir !== false;
    },
    writeBundle() {
      // When copyPublicDir is false (Android / Desktop builds that exclude public/content/),
      // still bundle lightweight offline UI assets (plush material textures & sound samples).
      if (copyPublicDir || !fs.existsSync(staticAssetsRoot)) return;
      const targetDir = path.join(outDir, 'assets');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.cpSync(staticAssetsRoot, targetDir, { recursive: true });
    },
  };
}

export default defineConfig({
  root: projectRoot,
  plugins: [vue(), vendorDrawioPlugin(), copyStaticAssetsPlugin()],
  optimizeDeps: {
    entries: ['index.html'],
    include: ['mermaid'],
  },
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
    proxy: {
      '/api': process.env.LEARNING_API_ORIGIN || 'http://127.0.0.1:8787',
      '/content/': {
        target: process.env.LEARNING_API_ORIGIN || 'http://127.0.0.1:8787',
        configure(proxy) {
          proxy.on('error', (_err, req, res) => {
            // Frontend-only offline dev fallback: serve existing static files from public/content/
            // while still enforcing source/versions blocking and active-doc sandbox headers.
            if (!('writeHead' in res) || res.headersSent) return
            const rawUrl = (req.url || '').split('?', 1)[0]
            let rel = ''
            try {
              rel = decodeURIComponent(rawUrl.replace(/^\/content\//, ''))
            } catch {
              res.writeHead(400)
              res.end('Bad Request')
              return
            }
            const parts = rel.split('/').filter(Boolean)
            const blockedSubdir =
              parts.length >= 2 && (parts[1].toLowerCase() === 'source' || parts[1].toLowerCase() === 'versions')
            if (
              !parts.length ||
              parts.some(part => part === '.' || part === '..') ||
              rel.includes('\\') ||
              rel.includes('\0') ||
              blockedSubdir
            ) {
              res.writeHead(404)
              res.end('Not Found')
              return
            }
            const contentRoot = path.resolve(projectRoot, 'public', 'content')
            const filePath = path.resolve(contentRoot, ...parts)
            if (!filePath.startsWith(contentRoot + path.sep)) {
              res.writeHead(404)
              res.end('Not Found')
              return
            }
            try {
              const stat = fs.statSync(filePath)
              if (!stat.isFile()) {
                res.writeHead(404)
                res.end('Not Found')
                return
              }
              const ext = path.extname(filePath).toLowerCase()
              const headers: Record<string, string> = {
                'Content-Type': VENDOR_MIME[ext] || 'application/octet-stream',
                'Content-Length': String(stat.size),
                'Cache-Control': 'no-cache',
              }
              if (ext === '.html' || ext === '.htm' || ext === '.svg') {
                headers['X-Content-Type-Options'] = 'nosniff'
                headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
              }
              res.writeHead(200, headers)
              if (req.method === 'HEAD') {
                res.end()
                return
              }
              fs.createReadStream(filePath).pipe(res)
            } catch {
              res.writeHead(404)
              res.end('Not Found')
            }
          })
        },
      },
    },
    // Vite replaces its default deny list when a project supplies one.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', ...privateData] },
    watch: { ignored: watchIgnored },
  },
})
