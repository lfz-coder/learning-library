import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen


class RecoveryTests(unittest.TestCase):
    def test_killed_service_resumes_same_task_without_refetching_completed_page(self):
        first_hits = []
        second_started = threading.Event()
        release = threading.Event()

        class Site(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == '/robots.txt':
                    data = b'User-agent: *\nAllow: /'
                elif self.path == '/':
                    data = b'<a href="one.html">One</a><a href="two.html">Two</a>'
                elif self.path == '/one.html':
                    first_hits.append(1)
                    data = b'<main>one</main>'
                elif self.path == '/two.html':
                    second_started.set()
                    release.wait(15)
                    data = b'<main>two</main>'
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def log_message(self, *args):
                pass

        site = ThreadingHTTPServer(('127.0.0.1',0), Site)
        self.addCleanup(site.server_close)
        threading.Thread(target=site.serve_forever,daemon=True).start()
        self.addCleanup(site.shutdown)
        self.addCleanup(release.set)
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, LEARNING_PORT='0', LEARNING_DATA_DIR=tmp,
                       LEARNING_CONTENT_DIR=tmp+'/content', IMPORT_WORKERS='1',
                       LEARNING_ALLOW_PRIVATE_FETCH='1')
            def start():
                process = subprocess.Popen([sys.executable,'-m','server.import_server'],env=env,
                                           cwd=Path(__file__).resolve().parents[1], stdout=subprocess.PIPE,text=True)
                return process, process.stdout.readline().strip().split()[-1]
            def stop(process):
                process.kill()
                process.wait(timeout=10)
                process.stdout.close()

            process, base = start()
            try:
                source = {'id':'restart','name':'Recovery','homepage':f'http://127.0.0.1:{site.server_port}/',
                          'pageConcurrency':1,'retries':0}
                req = Request(base+'/api/import',data=json.dumps({'source':source}).encode(),
                              headers={'Content-Type':'application/json'})
                with urlopen(req,timeout=5) as response:
                    task = json.load(response)['id']
                self.assertTrue(second_started.wait(10))
                with urlopen(req, timeout=5) as response:
                    self.assertEqual(json.load(response)["id"], task)
                with urlopen(base+"/api/import", timeout=5) as response:
                    self.assertEqual(len(json.load(response)), 1)
                for path in ("/api/sources/restart","/api/import/"+task+"/history"):
                    with self.assertRaises(HTTPError) as blocked:
                        urlopen(Request(base+path, method="DELETE"),timeout=5)
                    self.assertEqual(blocked.exception.code,409)
            finally:
                stop(process)
            release.set()
            process, base = start()
            try:
                until = time.monotonic()+12
                while time.monotonic()<until:
                    with urlopen(base+'/api/import/'+task,timeout=3) as response:
                        state = json.load(response)
                    if state['status'] not in ('queued','running'):
                        break
                    time.sleep(.1)
                self.assertEqual(state['status'],'succeeded',state)
                self.assertEqual(state['attempt'],1)
                self.assertEqual(len(first_hits),1)
                manifest=json.loads(Path(tmp,'content','restart','manifest.json').read_text())
                self.assertEqual([p['title'] for p in manifest['pages']],['One','Two'])
                with urlopen(Request(base+"/api/import/"+task+"/history",method="DELETE"),timeout=5) as deleted:
                    self.assertEqual(deleted.status,200)
                with urlopen(base+"/api/import",timeout=5) as response:
                    self.assertEqual(json.load(response),[])
                self.assertTrue(Path(tmp,'content','restart',manifest['pages'][0]['local_path']).is_file())
            finally:
                stop(process)
