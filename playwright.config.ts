import {defineConfig} from '@playwright/test'
export default defineConfig({
  testDir:'./tests/browser', workers:1,
  use:{baseURL:'http://127.0.0.1:19731', channel:process.env.PLAYWRIGHT_CHANNEL || undefined, launchOptions:{args:['--mute-audio', '--autoplay-policy=document-user-activation-required']}},
  webServer:{command:'python3 tests/browser/site.py',url:'http://127.0.0.1:19731',reuseExistingServer:false},
})
