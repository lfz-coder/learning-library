import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
const privateData = ['**/server/data/**', '**/browser-profiles/**']

export default defineConfig({
  plugins: [vue()],
  server: {
    proxy: { '/api': 'http://127.0.0.1:8787' },
    // Vite replaces its default deny list when a project supplies one.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', ...privateData] },
    watch: { ignored: privateData },
  },
})
