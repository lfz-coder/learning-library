import unittest

from server.adapters import D2LAdapter, GenericHtmlAdapter, MkDocsAdapter, adapter_for


class AdapterTests(unittest.TestCase):
    def test_catalog_skips_account_actions_and_hidden_links_without_hiding_tutorials(self):
        html = b"""<nav id="quarto-sidebar" class="md-nav">
            <a class="sidebar-link" href="/sign-in?next=docs">Sign in</a>
            <a class="sidebar-link" href="/account/logout?return_to=/">Log out</a>
            <a class="sidebar-link" href="/user?action=sign_out">Sign out</a>
            <div hidden><a class="sidebar-link" href="/placeholder">Template</a></div>
            <a class="sidebar-link" href="/docs/login-guide">Authentication guide</a>
            <a class="sidebar-link" href="/docs/session?topic=logout">Session guide</a>
            </nav>"""
        for adapter in (GenericHtmlAdapter(), MkDocsAdapter(), D2LAdapter()):
            with self.subTest(adapter=adapter.name):
                pages = adapter.discover(html, "https://example.org/")
                self.assertEqual([p.title for p in pages], ["Authentication guide", "Session guide"])

    def test_csdn_column_uses_author_subdomain_and_all_pages_without_sidebar_links(self):
        url = "https://blog.csdn.net/author/category_123.html"
        alias = "https://writer.blog.csdn.net"
        adapter = adapter_for(url)
        self.assertEqual(adapter.name, "csdn")
        self.assertFalse(GenericHtmlAdapter().allows_page(url, alias + "/article/details/1"))
        self.assertFalse(adapter.allows_page(url, "https://blog.csdn.net.example.org/article/details/1"))
        html = f"""
            <aside><a href="/article/details/0">热门文章</a></aside>
            <ul class="column_article_list">
              <li><a href="{alias}/article/details/1?from=column"><h2>第一篇</h2>摘要</a></li>
              <li><a href="https://example.org/article/details/5">外站</a></li>
            </ul>
            <script>var baseUrl = '{alias}/category_123'
            var pageSize = 1; var listTotal = 2;</script>"""
        def fetch(target):
            self.assertEqual(target, alias + "/category_123_2.html")
            return html.replace("第一篇", "第二篇").replace("details/1?", "details/2?").encode()
        pages = adapter.discover_all(html.encode(), url, fetch)
        self.assertEqual([(p.title, p.url) for p in pages], [
            ("第一篇", alias + "/article/details/1"), ("第二篇", alias + "/article/details/2"),
        ])
        with self.assertRaisesRegex(RuntimeError, "目录不完整"):
            adapter.discover_all(html.encode(), url, lambda _: html.encode())

    def test_csdn_single_article_preserves_code_lines_and_offline_math(self):
        from bs4 import BeautifulSoup
        url = "https://writer.blog.csdn.net/article/details/12"
        adapter = adapter_for(url)
        html = """<main><h1 id="articleContentId">文章</h1><div id="content_views">
            <pre><code><ol><li><div class="hljs-ln-code">line 1</div></li>
            <li><div class="hljs-ln-code">  line 2</div></li></ol></code>
            <div class="opt-box">登录复制</div></pre><img class="mathcode" alt="x^2" src="https://latex.csdn.net/eq?x">
            <iframe src="https://example.org/embed"></iframe></div>
            <aside><a href="/article/details/13">推荐阅读</a></aside></main>""".encode()
        self.assertEqual([p.title for p in adapter.discover(html, url)], ["文章"])
        soup = BeautifulSoup(adapter.extract(html, url), "html.parser")
        self.assertEqual(soup.code.text, "line 1\n  line 2")
        self.assertEqual(soup.select_one(".math").text, "x^2")
        self.assertEqual(soup.a["href"], "https://example.org/embed")
        self.assertIsNone(soup.select_one("aside, iframe, img, .opt-box"))

    def test_csdn_aliases_keep_the_requested_article_and_catalog_page(self):
        source = "https://blog.csdn.net/author/category_123.html"
        alias = "https://writer.blog.csdn.net"
        adapter = adapter_for(source)
        self.assertTrue(adapter.allows_redirect(source, alias + "/category_123_1.html"))
        self.assertFalse(adapter.allows_redirect(source, alias + "/category_123_2.html"))
        self.assertFalse(adapter.allows_redirect(source, alias + "/category_456.html"))
        post = "https://blog.csdn.net/author/article/details/123"
        self.assertTrue(adapter.allows_redirect(post, alias + "/article/details/123?ref=public"))
        self.assertFalse(adapter.allows_redirect(post, alias + "/article/details/456"))
        self.assertFalse(adapter.allows_redirect(post, source))

    def test_adapter_selection(self):
        self.assertIsInstance(adapter_for("https://zh.d2l.ai/"), D2LAdapter)
        self.assertIsInstance(adapter_for("https://docs.example.com", "mkdocs"), MkDocsAdapter)
        self.assertIsInstance(adapter_for("https://docs.example.com", "", "generic"), GenericHtmlAdapter)

    def test_mkdocs_hierarchy(self):
        html = b'<nav class="md-sidebar"><ul><li><a href="intro/">Intro</a><ul><li><a href="intro/start.html">Start</a></li></ul></li></ul></nav>'
        pages = MkDocsAdapter().discover(html, "https://docs.example.com/")
        self.assertEqual(len(pages), 2)
        self.assertEqual(pages[1].parent_url, "https://docs.example.com/intro/")

    def test_catalog_indexes_wrapped_parent_after_children_once(self):
        from unittest.mock import patch
        html = ('<nav class="md-nav" id="quarto-sidebar"><ul><li><ul>'
                + ''.join(f'<li><a class="sidebar-link" href="/{i}">Page {i}</a></li>' for i in range(200))
                + '</ul><div><a class="sidebar-link" href="/group">Parent</a></div></li></ul></nav>')
        for adapter in (GenericHtmlAdapter(), MkDocsAdapter(), D2LAdapter()):
            with self.subTest(adapter=adapter.name), patch.object(
                adapter, "catalog_target", wraps=adapter.catalog_target,
            ) as resolve:
                pages = adapter.discover(html.encode(), "https://example.org/")
                self.assertEqual(len(pages), 201)
                self.assertEqual(resolve.call_count, 201)
                self.assertEqual({p.parent_url for p in pages[:-1]}, {"https://example.org/group"})
                self.assertIsNone(pages[-1].parent_url)

    def test_non_link_folder_does_not_nest_siblings_under_first_child(self):
        html = '''<nav class="md-sidebar"><ul>
            <li><span>PBR</span>
              <ul>
                <li><a href="07 PBR/01 Theory/">理论</a></li>
                <li><a href="07 PBR/02 Lighting/">光照</a></li>
                <li><span>IBL</span>
                  <ul>
                    <li><a href="07 PBR/03 IBL/01 Diffuse/">漫反射辐照</a></li>
                    <li><a href="07 PBR/03 IBL/02 Specular/">镜面IBL</a></li>
                  </ul>
                </li>
              </ul>
            </li>
        </ul></nav>'''.encode("utf-8")
        for adapter in (MkDocsAdapter(), GenericHtmlAdapter()):
            pages = adapter.discover(html, "https://learnopengl-cn.github.io/")
            by_title = {p.title: p for p in pages}
            self.assertIsNone(by_title["理论"].parent_url)
            self.assertIsNone(by_title["光照"].parent_url)
            self.assertIsNone(by_title["漫反射辐照"].parent_url)
            self.assertIsNone(by_title["镜面IBL"].parent_url)

    def test_d2l_quarto_nested_chapter_hierarchy(self):
        html = '''<nav id="quarto-sidebar"><ul>
            <li><a class="sidebar-link" href="chapter_basics/index.html">基础篇</a>
              <ul>
                <li><a class="sidebar-link" href="chapter_preliminaries/index.html">1 预备知识</a></li>
                <li><a class="sidebar-link" href="chapter_preliminaries/ndarray.html">1.1 数据操作</a></li>
                <li><a class="sidebar-link" href="chapter_linear/index.html">2 线性回归</a></li>
                <li><a class="sidebar-link" href="chapter_linear/linear.html">2.1 线性回归</a></li>
              </ul>
            </li>
        </ul></nav>'''.encode("utf-8")
        pages = D2LAdapter().discover(html, "https://zh.d2l.ai/")
        by_title = {p.title: p for p in pages}
        self.assertEqual(by_title["1 预备知识"].parent_url, "https://zh.d2l.ai/chapter_basics/index.html")
        self.assertEqual(by_title["1 预备知识"].page_type, "group")
        self.assertEqual(by_title["1.1 数据操作"].parent_url, "https://zh.d2l.ai/chapter_preliminaries/index.html")
        self.assertEqual(by_title["2 线性回归"].parent_url, "https://zh.d2l.ai/chapter_basics/index.html")
        self.assertEqual(by_title["2 线性回归"].page_type, "group")
        self.assertEqual(by_title["2.1 线性回归"].parent_url, "https://zh.d2l.ai/chapter_linear/index.html")



class ArticleExtractionTests(unittest.TestCase):
    def test_tex_scripts_and_article_semantics_survive_cleaning(self):
        from bs4 import BeautifulSoup
        content = b'''<nav>menu</nav><article><header><h1>Title</h1></header>
            <p>text <script type="math/tex">a+b</script></p>
            <script type="math/tex; mode=display">x^2</script><script>ignored()</script>
            <aside>A note</aside><pre><code>$cost</code></pre><table><tr><td>1</td></tr></table>
            <img data-src="diagram.png" loading="lazy"></article>'''
        for adapter in (GenericHtmlAdapter(),MkDocsAdapter()):
            body = BeautifulSoup(adapter.extract(content,'https://example.org/page'),'html.parser')
            self.assertEqual(body.select_one('.math.inline').text,'a+b')
            self.assertEqual(body.select_one('.math.display').text,'x^2')
            self.assertIsNone(body.find('script'))
            self.assertEqual(body.find('h1').text,'Title')
            self.assertEqual(body.find('code').text,'$cost')
            self.assertEqual(body.find('aside').text,'A note')
            self.assertEqual(body.find('img')['src'],'diagram.png')

    def test_extensionless_catalog_and_standalone_article(self):
        adapter=GenericHtmlAdapter()
        base='https://example.org/'
        pages=adapter.discover(b'<nav><a href="/guide/start">Guide</a><a href="#local">local</a><a href="figure.png">img</a></nav>',base)
        self.assertEqual([p.url for p in pages],[base+'guide/start'])
        self.assertEqual([p.title for p in adapter.discover(b'<article><h1>Standalone</h1><p>Read <a href="other">Other</a></p></article>',base)],['Standalone', 'Other'])

    def test_path_patterns_and_srcset(self):
        from server.page_paths import matches_path
        from server.article_assets import srcset_candidates
        self.assertTrue(matches_path('https://example.org/docs/sub/a.html','docs/**/*.html'))
        self.assertTrue(matches_path('https://example.org/docs/a.html','docs/**/*.html'))
        self.assertFalse(matches_path('https://example.org/docs/sub/a.html','docs/*.html'))
        self.assertTrue(matches_path('https://example.org/docs/guide/', '**/*.html'))
        self.assertEqual(list(srcset_candidates('data:image/png;base64,xx 1x,large.png 2x')),
                         [('data:image/png;base64,xx','1x'),('large.png','2x')])

    def test_mkdocs_tabbed_set_normalized_to_panel_tabset(self):
        from bs4 import BeautifulSoup
        html = b'''<article><div class="tabbed-set">
            <input type="radio" name="t1" checked><input type="radio" name="t1">
            <div class="tabbed-labels"><label>Python</label><label>Rust</label></div>
            <div class="tabbed-content"><div class="tabbed-block"><p>py</p></div><div class="tabbed-block"><p>rs</p></div></div>
        </div></article>'''
        cleaned = MkDocsAdapter().extract(html, "https://docs.example.com/guide")
        soup = BeautifulSoup(cleaned, "html.parser")
        tabs = soup.select(".panel-tabset [role=tab]")
        panes = soup.select(".panel-tabset .tab-pane")
        self.assertEqual([t.text for t in tabs], ["Python", "Rust"])
        self.assertEqual(len(panes), 2)
        self.assertEqual(tabs[0]["aria-controls"], panes[0]["id"])

if __name__ == "__main__":
    unittest.main()
