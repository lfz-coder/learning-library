import unittest
from server.framework_scope import detect_frameworks, extract_framework_view, FrameworkSelectionRequired

HTML = '''<p>keep <img src="data:image/png;base64,AAA"></p>
<div class="panel-tabset"><div role="tablist">
<button role="tab" aria-controls="pt">PyTorch</button><button role="tab" aria-controls="tf">TensorFlow</button><button role="tab" aria-controls="jx">JAX</button><button role="tab" aria-controls="mx">MXNet</button>
</div><div class="tab-content"><div id="pt"><p>PYTORCH_ONLY</p></div><div id="tf"><p>TF_ONLY</p></div><div id="jx"><p>JAX_ONLY</p></div><div id="mx"><p>MX_ONLY</p></div></div></div>
<div class="panel-tabset"><div role="tablist">
<button role="tab" aria-controls="pt2">PyTorch</button><button role="tab" aria-controls="tf2">TensorFlow</button><button role="tab" aria-controls="jx2">JAX</button><button role="tab" aria-controls="mx2">MXNet</button>
</div><div class="tab-content"><div id="pt2"><p>PYTORCH_TWO</p></div><div id="tf2"><p>TF_TWO</p></div><div id="jx2"><p>JAX_TWO</p></div><div id="mx2"><p>MX_TWO</p></div></div></div>
<p>$$x^2$$</p>'''

class FrameworkScopeTests(unittest.TestCase):
    def test_detects_repeated_framework_tabs(self):
        self.assertEqual(detect_frameworks(HTML).frameworks, ['PyTorch', 'TensorFlow', 'JAX', 'MXNet'])

    def test_requires_explicit_selection(self):
        with self.assertRaises(FrameworkSelectionRequired):
            extract_framework_view(HTML)

    def test_selected_variant_contains_only_its_markers(self):
        for name, own, other in [('PyTorch', 'PYTORCH', 'TF_ONLY'), ('JAX', 'JAX', 'MX_ONLY')]:
            out = extract_framework_view(HTML, name)
            self.assertIn(own, out)
            self.assertNotIn(other, out)
            self.assertIn('data:image/png;base64,AAA', out)
            self.assertIn('$$x^2$$', out)

    def test_all_and_plain_documents_are_unchanged(self):
        self.assertEqual(extract_framework_view(HTML, 'all'), HTML)
        plain = '<p>plain</p><img src="data:image/png;base64,BBB"><p>$x$</p>'
        self.assertEqual(extract_framework_view(plain), plain)

if __name__ == '__main__':
    unittest.main()

class FrameworkScopeEdgeTests(unittest.TestCase):
    def test_accepts_id_with_spaces_and_keeps_unrelated_tabsets(self):
        html = '''
        <div class="panel-tabset"><div role="tablist">
          <button role="tab" aria-controls="pytorch panel">PyTorch</button>
          <button role="tab" aria-controls="tensorflow-panel">TensorFlow</button>
        </div>
        <div id="pytorch panel"><p>PYTORCH</p></div>
        <div id="tensorflow-panel"><p>TENSORFLOW</p></div></div>
        <div class="panel-tabset"><div role="tablist">
          <button role="tab" aria-controls="other-pytorch">PyTorch</button>
          <button role="tab" aria-controls="other-topic">Other topic</button>
        </div>
        <div id="other-pytorch"><p>UNRELATED_PYTORCH</p></div>
        <div id="other-topic"><p>UNRELATED_TOPIC</p></div></div>
        <div class="panel-tabset"><div role="tablist">
          <button role="tab" aria-controls="pytorch panel 2">PyTorch</button>
          <button role="tab" aria-controls="tensorflow-panel-2">TensorFlow</button>
        </div>
        <div id="pytorch panel 2"><p>PYTORCH_TWO</p></div>
        <div id="tensorflow-panel-2"><p>TENSORFLOW_TWO</p></div></div>'''
        self.assertEqual(detect_frameworks(html).frameworks, ['PyTorch', 'TensorFlow'])
        out = extract_framework_view(html, 'PyTorch')
        self.assertIn('PYTORCH', out)
        self.assertIn('PYTORCH_TWO', out)
        self.assertIn('UNRELATED_PYTORCH', out)
        self.assertIn('UNRELATED_TOPIC', out)
        self.assertNotIn('TENSORFLOW_TWO', out)
