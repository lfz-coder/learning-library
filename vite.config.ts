import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
const privateData = ['**/server/data/**', '**/browser-profiles/**']

export default defineConfig({
  plugins: [vue()],
  build: {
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
