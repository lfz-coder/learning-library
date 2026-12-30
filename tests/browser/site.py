"""Serve built frontend, an isolated SQLite database and a deterministic reading fixture."""
import json
import mimetypes
import os
from pathlib import Path
from urllib.parse import quote
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer
from functools import partial

project = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(project))
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    os.environ.update(
        LEARNING_DATA_DIR=str(root / "db"),
        LEARNING_CONTENT_DIR=str(root / "content"),
        LEARNING_CACHE_DIR=str(root / "cache"),
        LEARNING_DICT_AUDIO_OFFLINE="1",
    )
    from scripts.setup_ecdict import build_sqlite_from_csv
    sample_dict_csv = root / "test_ecdict.csv"
    sample_dict_csv.write_text(
        "\n".join([
            "word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio",
            'gradient,\'greidiәnt,a graded change,"n. 倾斜度, 梯度, 坡度, 斜率\\nadj. 渐升的, 步行的",n:80/j:20,1,0,cet6 toefl gre,1200,1500,s:gradients,,',
            'transformer,træns\'fɒ:mә,an electrical device,"n. 变压器, 变换器, 转换器",n:100,1,0,cet6 toefl,5000,4000,s:transformers,,',
            'Transformers,,movie franchise,"n. 变形金刚（电影名）",n:100,0,0,,0,0,0:transformer/1:s,,',
            'running,\'rʌniŋ,act of running,"n. 运转, 赛跑, 流动\\nadj. 流动的, 跑着的, 连续的",n:50/j:50,4,1,gk cet4,300,350,0:run/1:i,,',
            'run,rʌn,move fast,"v. 跑, 奔跑, 运行\\nn. 奔跑, 路程",v:70/n:30,5,1,zk gk cet4 ky,100,120,p:ran/d:run/i:running/3:runs,,',
            'attention,ә\'tenʃәn,notice taken of someone or something,"n. 注意, 注意力, 关心, 立正",n:100,5,1,zk gk cet4 ky,400,450,,,',
            'applied,ә\'plaid,put to practical use,"adj. 应用的, 实用的",j:100,2,0,ielts,800,900,0:apply/1:pd,,',
            'apply,ә\'plai,make a request,"vt. 应用, 申请, 涂\\nvi. 申请, 适用",v:100,4,1,zk gk cet4 cet6 ky ielts,200,220,p:applied/d:applied/i:applying/3:applies,,',
            'machine learning,,field of AI,"[计] 机器学习",,0,0,,0,0,,,',
        ]),
        encoding="utf-8",
    )
    build_sqlite_from_csv(sample_dict_csv, root / "db" / "ecdict.db")
    from server import fetching
    from server.import_server import AUTO_BACKUP, Handler, IMPORTS, SEARCH, STORE
    from server.models import ImportProgress
    AUTO_BACKUP._default_backup_dir = (root / "backups").resolve()
    fetching.BrowserSession = partial(fetching.BrowserSession, headless=True)
    verified = threading.Event()
    preview_started = threading.Event()
    history = ImportProgress("history-test", source_id="d2l-zh", status="succeeded", progress=100, message="历史导入测试")
    STORE.save(history)
    IMPORTS.recover()
    IMPORTS.start_workers()
    source = root / "content/d2l-zh"
    source.mkdir(parents=True)
    chart = quote(
        '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20" viewBox="0 0 30 20">'
        '<rect x=".5" y=".5" width="29" height="19" rx="4" fill="#eef3ef" stroke="#9bb3a4"/>'
        '<path d="M5 15 Q13 5 25 6" fill="none" stroke="#2e6b4f" stroke-width="2" stroke-linecap="round"/>'
        '</svg>'
    )
    sample = (
        '<main><p id="first">一段选文</p><p id="second">一段选文</p>'
        f'<p id="mixed">前<img alt="曲线图" src="data:image/svg+xml,{chart}">'
        r'<span class="math inline">\(x^2\)</span>后</p>'
        '<a href="second.html#chapter">转到下一节</a></main>'
    )
    (source / "page.html").write_text(sample)
    (source / "second.html").write_text('<main><h2 id="chapter">目标正文</h2></main>')
    (source / "manifest.json").write_text(json.dumps({"pages": [
        {"id":"page","title":"选区检查","local_path":"page.html","original_url":"https://example.org/page.html"},
        {"id":"next","title":"下一节","local_path":"second.html","original_url":"https://example.org/second.html"},
    ]}))
    SEARCH.rebuild_all()

    class App(Handler):
        def fixture(self, path):
            if path == "/import-fixture/preview-active":
                with IMPORTS.lock:
                    active = bool(IMPORTS._previews.get("slow-preview"))
                return self.send_json(200, {"active": active and preview_started.is_set()})
            if path == "/import-fixture/verify":
                verified.set()
                return self.send_json(200, {"ok": True})
            if path == "/import-fixture/status":
                return self.send_json(200, {"ok": verified.is_set()})
            if path == "/import-fixture/catalog":
                if "validated=yes" in self.headers.get("Cookie", ""):
                    html = '<main><a href="/import-fixture/article">会话测试章节</a></main>'
                else:
                    html = """<form><label>请先登录<input type="password"></label></form>
                    <script>
                    setInterval(async () => {
                        const res = await fetch('/import-fixture/status')
                        if ((await res.json()).ok) {
                            document.cookie = 'validated=yes; path=/; max-age=180'
                            location.reload()
                        }
                    }, 200)
                    </script>"""
            elif path == "/import-fixture/article":
                html = """<main><article aria-busy="true"></article></main>
                    <script>setTimeout(() => {
                        const node = document.querySelector('article')
                        node.innerHTML = '<h1>会话测试章节</h1><p>异步正文已加载</p>'
                        node.removeAttribute('aria-busy')
                    }, 350)</script>"""
            elif path == "/import-fixture/slow":
                preview_started.set()
                html = '<article aria-busy="true">加载中…</article>'
            else:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html.encode())

        def do_GET(self):
            if self.path.startswith("/import-fixture/"):
                return self.fixture(self.path)
            if self.path.startswith("/api/") or self.path.split("?")[0] == "/mcp":
                return super().do_GET()
            url = self.path.split("?")[0]
            directory = root if url.startswith("/content/") else project / "dist"
            path = (directory / (url.lstrip("/") or "index.html")).resolve()
            if not path.is_relative_to(directory) or not path.is_file():
                return self.send_error(404)
            data = path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(path)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    class FixtureServer(ThreadingHTTPServer):
        # A cold browser can open more connections than Python 3.12's default backlog.
        request_queue_size = 128

    FixtureServer(("127.0.0.1",19731), App).serve_forever()
