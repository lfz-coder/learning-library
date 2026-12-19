from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

from scripts.setup_ecdict import build_sqlite_from_csv
from server.dictionary import (
    DictionaryService,
    clean_query,
    generate_lemma_candidates,
    parse_meanings,
    parse_tags,
)
import server.import_server as import_server


SAMPLE_CSV = """word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio
gradient,'greidiәnt,a graded change,"n. 倾斜度, 梯度, 坡度\\nadj. 渐升的, 步行的",n:80/j:20,1,0,cet6 toefl gre,1200,1500,s:gradients,,
run,rʌn,move fast,"v. 跑, 奔跑, 运行\\nn. 奔跑, 路程",v:70/n:30,5,1,zk gk cet4 ky,100,120,p:ran/d:run/i:running/3:runs,,
running,'rʌniŋ,act of running,"n. 运转, 赛跑\\nadj. 流动的, 连续的",n:50/j:50,4,1,gk cet4,300,350,0:run/1:i,,
apply,ә'plai,make a request,"vt. 应用, 申请, 涂\\nvi. 申请, 适用",v:100,4,1,zk gk cet4 cet6 ky ielts,200,220,p:applied/d:applied/i:applying/3:applies,,
applied,ә'plaid,put to practical use,"adj. 应用的, 实用的",j:100,2,0,ielts,800,900,0:apply/1:pd,,
transformer,træns'fɒ:mә,an electrical device,"n. 变压器, 变换器, 转换器",n:100,1,0,cet6 toefl,5000,4000,s:transformers,,
Transformers,,movie franchise,"n. 变形金刚（电影名）",n:100,0,0,,0,0,0:transformer/1:s,,
embedding,im'bediŋ,act of embedding,"n. 嵌入, 向量表示",n:100,0,0,,0,0,s:embeddings,,
stop,stɒp,cease moving,"v. 停止, 阻止\\nn. 车站, 停止",v:80/n:20,5,1,zk gk cet4,90,100,p:stopped/d:stopped/i:stopping,,
tokenize,'tәukәnaiz,split into tokens,"vt. 分词, 标记化",v:100,0,0,,0,0,i:tokenizing/d:tokenized,,
machine learning,,field of AI,"[计] 机器学习",,0,0,,0,0,,,
"""


class DictionaryUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="test-dict-")
        self.root = Path(self._tmp.name)
        csv_path = self.root / "sample.csv"
        csv_path.write_text(SAMPLE_CSV, encoding="utf-8")
        self.db_path = self.root / "ecdict.db"
        self.count = build_sqlite_from_csv(csv_path, self.db_path)
        self.svc = DictionaryService(self.root, db_path=self.db_path, audio_cache_dir=self.root / "audio-cache")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_build_and_status(self) -> None:
        self.assertEqual(self.count, 11)
        st = self.svc.status()
        self.assertTrue(st["available"])
        self.assertEqual(st["entries"], 11)

    def test_clean_query_and_parse_helpers(self) -> None:
        self.assertEqual(clean_query('  “gradient,”  '), "gradient")
        self.assertEqual(clean_query("  self-attention. "), "self-attention")
        meanings = parse_meanings("n. 倾斜度, 梯度\\na. 渐升的\\n[计] 张量")
        self.assertEqual(
            meanings,
            [
                {"pos": "n.", "text": "倾斜度, 梯度"},
                {"pos": "adj.", "text": "渐升的"},
                {"pos": "", "text": "[计] 张量"},
            ],
        )
        self.assertEqual(parse_tags("zk gk cet4 cet6 ky toefl", limit=4), ["CET4", "CET6", "考研", "TOEFL"])

    def test_exact_lookup_pos_and_tags(self) -> None:
        res = self.svc.lookup("  gradient. ")
        self.assertTrue(res["found"])
        self.assertEqual(res["word"], "gradient")
        self.assertEqual(res["phonetic"], "'greidiәnt")
        self.assertEqual(res["meanings"][0], {"pos": "n.", "text": "倾斜度, 梯度, 坡度"})
        self.assertEqual(res["meanings"][1], {"pos": "adj.", "text": "渐升的, 步行的"})
        self.assertEqual(res["tags"], ["CET6", "TOEFL", "GRE"])
        self.assertIsNone(res["lemma"])

    def test_exchange_lemmatization_and_proper_noun_resolution(self) -> None:
        res_running = self.svc.lookup("running")
        self.assertTrue(res_running["found"])
        self.assertEqual(res_running["lemma"], "run")
        self.assertIn("原形 run", str(res_running["lemmaHint"]))

        res_applied = self.svc.lookup("applied")
        self.assertTrue(res_applied["found"])
        self.assertEqual(res_applied["lemma"], "apply")
        self.assertIn("原形 apply", str(res_applied["lemmaHint"]))

        # Lowercase 'transformers' should resolve to lowercase lemma 'transformer' rather than movie title
        res_trans = self.svc.lookup("transformers")
        self.assertTrue(res_trans["found"])
        self.assertEqual(res_trans["word"], "transformers")
        self.assertEqual(res_trans["lemma"], "transformer")
        self.assertIn("变压器", res_trans["meanings"][0]["text"])
        self.assertEqual(res_trans["phonetic"], "træns'fɒ:mә")

    def test_rule_based_lemmatization(self) -> None:
        res_emb = self.svc.lookup("embeddings")
        self.assertTrue(res_emb["found"])
        self.assertEqual(res_emb["lemma"], "embedding")
        self.assertIn("向量表示", res_emb["meanings"][0]["text"])

        res_stopped = self.svc.lookup("stopped")
        self.assertTrue(res_stopped["found"])
        self.assertEqual(res_stopped["lemma"], "stop")

        res_tok = self.svc.lookup("tokenizing")
        self.assertTrue(res_tok["found"])
        self.assertEqual(res_tok["lemma"], "tokenize")
        self.assertIn("分词", res_tok["meanings"][0]["text"])

    def test_phrase_hit_and_graceful_miss(self) -> None:
        hit = self.svc.lookup("machine learning")
        self.assertTrue(hit["found"])
        self.assertTrue(hit["isPhrase"])
        self.assertIn("机器学习", hit["meanings"][0]["text"])

        miss_phrase = self.svc.lookup("attention mechanism")
        self.assertFalse(miss_phrase["found"])
        self.assertTrue(miss_phrase["isPhrase"])
        self.assertIn("朗读", str(miss_phrase["message"]))

        miss_word = self.svc.lookup("nonexistentwordxyz")
        self.assertFalse(miss_word["found"])
        self.assertFalse(miss_word["isPhrase"])
        self.assertIn("朗读", str(miss_word["message"]))

    def test_invalid_queries_raise_value_error(self) -> None:
        for bad in ("", "   ", "中文词语", "12345", ".,!?"):
            with self.assertRaises(ValueError):
                self.svc.lookup(bad)

    def test_audio_cache_and_offline_fallback(self) -> None:
        old = os.environ.get("LEARNING_DICT_AUDIO_OFFLINE")
        os.environ["LEARNING_DICT_AUDIO_OFFLINE"] = "1"
        try:
            self.assertIsNone(self.svc.get_audio("gradient", "us"))
            # Seed a fake cached MP3 file and verify cache hit works offline
            import hashlib

            cache_dir = self.root / "audio-cache"
            cache_dir.mkdir(parents=True, exist_ok=True)
            key = hashlib.sha256(b"us:gradient").hexdigest()[:32]
            fake_mp3 = b"ID3" + b"\x00" * 300
            (cache_dir / f"us_{key}.mp3").write_bytes(fake_mp3)

            cached = self.svc.get_audio("gradient", "us")
            self.assertIsNotNone(cached)
            assert cached is not None
            data, content_type, is_cached = cached
            self.assertEqual(data, fake_mp3)
            self.assertEqual(content_type, "audio/mpeg")
            self.assertTrue(is_cached)
        finally:
            if old is None:
                os.environ.pop("LEARNING_DICT_AUDIO_OFFLINE", None)
            else:
                os.environ["LEARNING_DICT_AUDIO_OFFLINE"] = old

    def test_http_endpoints(self) -> None:
        old_dict = import_server.DICTIONARY
        old_offline = os.environ.get("LEARNING_DICT_AUDIO_OFFLINE")
        import_server.DICTIONARY = self.svc
        os.environ["LEARNING_DICT_AUDIO_OFFLINE"] = "1"
        server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            with urlopen(f"{base}/api/dictionary/status") as resp:
                self.assertEqual(resp.status, 200)
                st = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(st["available"])
                self.assertEqual(st["entries"], 11)

            with urlopen(f"{base}/api/dictionary/lookup?q=gradient") as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(data["found"])
                self.assertEqual(data["word"], "gradient")

            with self.assertRaises(HTTPError) as ctx:
                urlopen(f"{base}/api/dictionary/lookup?q=%E4%B8%AD%E6%96%87")
            self.assertEqual(ctx.exception.code, 400)

            with self.assertRaises(HTTPError) as ctx:
                urlopen(f"{base}/api/dictionary/audio?word=gradient&accent=uk")
            self.assertEqual(ctx.exception.code, 404)
        finally:
            server.shutdown()
            server.server_close()
            import_server.DICTIONARY = old_dict
            if old_offline is None:
                os.environ.pop("LEARNING_DICT_AUDIO_OFFLINE", None)
            else:
                os.environ["LEARNING_DICT_AUDIO_OFFLINE"] = old_offline

    def test_corrupt_db_and_huge_query_degrade_gracefully(self):
        corrupt = self.root / "corrupt.db"
        corrupt.write_bytes(b"not a valid sqlite file")
        svc = DictionaryService(self.root, db_path=corrupt)
        res = svc.lookup("   " + "a" * 5000)
        self.assertFalse(res["found"])
        self.assertFalse(res["available"])

    def test_audio_cache_prunes_oldest_entries_when_over_budget(self):
        import time
        from unittest.mock import patch
        import http.client

        cache_dir = self.root / "bounded-cache"
        svc = DictionaryService(
            self.root,
            db_path=self.db_path,
            audio_cache_dir=cache_dir,
            max_audio_cache_files=2,
            max_audio_cache_bytes=10 * 1024,
        )
        fake_mp3 = b"ID3" + b"\x00" * 300

        class _FakeResp:
            status = 200
            headers = {"Content-Type": "audio/mpeg"}

            def read(self, _n=-1):
                return fake_mp3

            def __enter__(self):
                return self

            def __exit__(self, *_a):
                return False

        old_offline = os.environ.pop("LEARNING_DICT_AUDIO_OFFLINE", None)
        try:
            with patch("server.dictionary.urllib.request.urlopen", return_value=_FakeResp()):
                for w in ("alpha", "beta", "gamma"):
                    res = svc.get_audio(w, "us")
                    self.assertIsNotNone(res)
                    time.sleep(0.02)
            cached_files = sorted(cache_dir.glob("*.mp3"))
            self.assertEqual(len(cached_files), 2)

            # HTTPException from upstream should return None cleanly instead of raising
            with patch("server.dictionary.urllib.request.urlopen", side_effect=http.client.IncompleteRead(b"")):
                self.assertIsNone(svc.get_audio("delta", "us"))
        finally:
            if old_offline is not None:
                os.environ["LEARNING_DICT_AUDIO_OFFLINE"] = old_offline


if __name__ == "__main__":
    unittest.main()
