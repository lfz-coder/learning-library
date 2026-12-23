import { test, expect } from '@playwright/test'

const MLP_4_1_HTML = `
<main>
  <h1>4.1 多层感知机</h1>
  <p>多层感知机在网络中加入一个或多个隐藏层来克服线性模型的限制。</p>
  <ol>
    <li>练习 1：计算激活函数导数。</li>
    <li>练习 2：证明单隐藏层逼近能力。</li>
  </ol>
  <div class="tabset-margin-container"></div>
  <div class="panel-tabset" data-group="framework">
    <ul class="nav nav-tabs" role="tablist">
      <li class="nav-item" role="presentation"><a aria-controls="tabset-1-1" aria-selected="true" class="nav-link active" href="" id="tabset-1-1-tab" role="tab">PyTorch</a></li>
      <li class="nav-item" role="presentation"><a aria-controls="tabset-1-2" aria-selected="false" class="nav-link" href="" id="tabset-1-2-tab" role="tab">TensorFlow</a></li>
      <li class="nav-item" role="presentation"><a aria-controls="tabset-1-3" aria-selected="false" class="nav-link" href="" id="tabset-1-3-tab" role="tab">JAX</a></li>
      <li class="nav-item" role="presentation"><a aria-controls="tabset-1-4" aria-selected="false" class="nav-link" href="" id="tabset-1-4-tab" role="tab">MXNet</a></li>
    </ul>
    <div class="tab-content" data-group="framework">
      <div aria-labelledby="tabset-1-1-tab" class="tab-pane active" id="tabset-1-1" role="tabpanel">
        <p><a href="https://d2l.discourse.group/t/1796">讨论</a></p>
      </div>
      <div aria-labelledby="tabset-1-2-tab" class="tab-pane" id="tabset-1-2" role="tabpanel">
        <p><a href="https://d2l.discourse.group/t/1795">讨论</a></p>
      </div>
      <div aria-labelledby="tabset-1-3-tab" class="tab-pane" id="tabset-1-3" role="tabpanel">
        <p><a href="https://d2l.discourse.group/t/17984">讨论</a></p>
      </div>
      <div aria-labelledby="tabset-1-4-tab" class="tab-pane" id="tabset-1-4" role="tabpanel">
        <p><a href="https://d2l.discourse.group/t/1797">讨论</a></p>
      </div>
    </div>
  </div>
</main>
`

const ORDINARY_TABSET_HTML = `
<main>
  <h1>普通内容选项卡</h1>
  <p>正文导语。</p>
  <div class="panel-tabset">
    <ul class="nav nav-tabs" role="tablist">
      <li class="nav-item" role="presentation"><a aria-controls="ord-1" aria-selected="true" class="nav-link active" href="" id="ord-1-tab" role="tab">概念说明</a></li>
      <li class="nav-item" role="presentation"><a aria-controls="ord-2" aria-selected="false" class="nav-link" href="" id="ord-2-tab" role="tab">补充推导</a></li>
    </ul>
    <div class="tab-content">
      <div aria-labelledby="ord-1-tab" class="tab-pane active" id="ord-1" role="tabpanel">
        <p>这是概念说明内容。</p>
      </div>
      <div aria-labelledby="ord-2-tab" class="tab-pane" id="ord-2" role="tabpanel">
        <p>这是补充推导内容。</p>
      </div>
    </div>
  </div>
</main>
`

test.describe('Single framework tabset unification and non-framework isolation', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/library/d2l-zh/chapters', route =>
      route.fulfill({
        json: {
          pages: [
            { id: 'mlp-4-1', sourceId: 'd2l-zh', title: '4.1 多层感知机', localPath: 'mlp-4-1.html', order: 0 },
            { id: 'ordinary-tabs', sourceId: 'd2l-zh', title: '普通内容选项卡', localPath: 'ordinary-tabs.html', order: 1 },
          ],
          trash: [],
        },
      }),
    )
    await page.route('**/content/d2l-zh/mlp-4-1.html', route =>
      route.fulfill({ contentType: 'text/html', body: MLP_4_1_HTML }),
    )
    await page.route('**/content/d2l-zh/ordinary-tabs.html', route =>
      route.fulfill({ contentType: 'text/html', body: ORDINARY_TABSET_HTML }),
    )
  })

  test('desktop: single framework tabset (4.1 MLP) promotes to top bar, enables seamless style, and syncs discussion link', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', err => errors.push(String(err)))

    await page.goto('/')
    const bar = page.locator('.framework-bar')
    await expect(bar).toBeVisible()
    await expect(bar.getByRole('tab')).toHaveText(['PyTorch', 'TensorFlow', 'JAX', 'MXNet'])

    const tabset = page.locator('.snapshot .panel-tabset').first()
    await expect(tabset).toHaveClass(/framework-seamless/)
    await expect(tabset.locator(':scope > .nav-tabs')).toBeHidden()

    // Verify seamless removes card border/box and keeps natural paragraph spacing on the discussion link.
    const styles = await tabset.evaluate(el => {
      const cs = getComputedStyle(el)
      const activeP = el.querySelector('.tab-pane:not([hidden]) p')
      const pcs = activeP ? getComputedStyle(activeP) : null
      return {
        borderTopWidth: cs.borderTopWidth,
        boxShadow: cs.boxShadow,
        pMarginBottom: pcs ? parseFloat(pcs.marginBottom) : 0,
      }
    })
    expect(styles.borderTopWidth).toBe('0px')
    expect(styles.boxShadow).toBe('none')
    expect(styles.pMarginBottom).toBeGreaterThan(0)

    const expectedLinks: Array<[string, string]> = [
      ['PyTorch', 'https://d2l.discourse.group/t/1796'],
      ['TensorFlow', 'https://d2l.discourse.group/t/1795'],
      ['JAX', 'https://d2l.discourse.group/t/17984'],
      ['MXNet', 'https://d2l.discourse.group/t/1797'],
    ]
    for (const [fw, href] of expectedLinks) {
      await bar.getByRole('tab', { name: fw }).click()
      const visibleLink = tabset.locator('.tab-pane:not([hidden]) a')
      await expect(visibleLink).toHaveCount(1)
      await expect(visibleLink).toHaveText('讨论')
      await expect(visibleLink).toHaveAttribute('href', href)
    }

    // Compare mode toggle temporarily restores local tabs and hides them again cleanly.
    await bar.getByRole('button', { name: '对比模式' }).click()
    await expect(tabset).not.toHaveClass(/framework-seamless/)
    await expect(tabset.locator(':scope > .nav-tabs')).toBeVisible()
    await bar.getByRole('button', { name: '隐藏局部标签' }).click()
    await expect(tabset).toHaveClass(/framework-seamless/)
    await expect(tabset.locator(':scope > .nav-tabs')).toBeHidden()

    expect(errors).toEqual([])
  })

  test('desktop: ordinary single non-framework tabset stays a normal inline tab card', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', err => errors.push(String(err)))

    await page.goto('/')
    await page.getByRole('button', { name: /普通内容选项卡/ }).click()

    await expect(page.locator('.framework-bar')).toHaveCount(0)
    const tabset = page.locator('.snapshot .panel-tabset').first()
    await expect(tabset).toBeVisible()
    await expect(tabset).not.toHaveClass(/framework-seamless/)
    await expect(tabset.locator(':scope > .nav-tabs')).toBeVisible()
    await expect(tabset.locator('.tab-pane:not([hidden])')).toContainText('这是概念说明内容。')

    await tabset.getByRole('tab', { name: '补充推导' }).click()
    await expect(tabset.locator('.tab-pane:not([hidden])')).toContainText('这是补充推导内容。')
    expect(errors).toEqual([])
  })

  test('mobile: single framework tabset (4.1 MLP) works cleanly at 390x844', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', err => errors.push(String(err)))

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')

    const bar = page.locator('.framework-bar')
    await expect(bar).toBeVisible()
    const tabset = page.locator('.snapshot .panel-tabset').first()
    await expect(tabset).toHaveClass(/framework-seamless/)
    await expect(tabset.locator(':scope > .nav-tabs')).toBeHidden()

    await bar.getByRole('tab', { name: 'TensorFlow' }).click()
    await expect(tabset.locator('.tab-pane:not([hidden]) a')).toHaveAttribute('href', 'https://d2l.discourse.group/t/1795')
    expect(errors).toEqual([])
  })
})
