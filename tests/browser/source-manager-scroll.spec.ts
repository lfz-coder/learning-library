import { expect, test } from '@playwright/test'

test.describe('SourceManager & LibraryManagerDialog scroll and focus UX', () => {
  test('scrolls source list to top and focuses name input on new/edit, keeps shelf editors in view, and resets dialog-body scroll on tab switch', async ({ page, request }) => {
    const suffix = Date.now().toString(36)

    // Seed enough sources so .source-scroll overflows vertically
    const seededNames: string[] = []
    for (let i = 1; i <= 14; i++) {
      const name = `滚动测试资料 ${String(i).padStart(2, '0')} (${suffix})`
      seededNames.push(name)
      const res = await request.post('/api/sources', {
        data: {
          source: {
            id: `scroll-src-${suffix}-${i}`,
            name,
            homepage: '',
            description: `用于验证资料源管理滚动与聚焦行为的测试卡片 #${i}`,
            kind: 'book',
          },
        },
      })
      expect(res.ok()).toBeTruthy()
    }

    await page.setViewportSize({ width: 1280, height: 760 })
    await page.goto('/')
    await expect(page.locator('.app-bar')).toBeVisible()

    // Open 资料管理 dialog
    await page.locator('.rail-footer-btn', { hasText: '资料管理' }).click()
    const manager = page.getByRole('dialog', { name: '资料管理' })
    await expect(manager).toBeVisible()

    const sourceScroll = manager.locator('.source-scroll')
    await expect(sourceScroll).toBeVisible()

    // Ensure .source-scroll overflows and scroll to the bottom immediately
    const scrollMetrics = await sourceScroll.evaluate(el => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
      return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
    })
    expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight)
    expect(scrollMetrics.scrollTop).toBeGreaterThan(0)

    // 1. Click "+ 添加资料" -> "新建在线 / 空白资料源"
    const addBtn = manager.getByRole('button', { name: '添加资料', exact: true })
    await addBtn.click()
    if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
      await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
    }

    const sourceForm = manager.locator('.source-form')
    const nameInput = sourceForm.getByLabel('资料源名称')
    await expect(sourceForm).toBeVisible()
    await expect(nameInput).toBeFocused()

    // Smooth scroll should reach top (scrollTop === 0)
    await expect
      .poll(async () => sourceScroll.evaluate(el => el.scrollTop), { timeout: 3000 })
      .toBe(0)

    // Verify .source-form is clearly visible at the top of .source-scroll
    const [scrollBox, formBox] = await Promise.all([sourceScroll.boundingBox(), sourceForm.boundingBox()])
    expect(scrollBox).not.toBeNull()
    expect(formBox).not.toBeNull()
    expect(formBox!.y).toBeGreaterThanOrEqual(scrollBox!.y - 2)
    expect(formBox!.y).toBeLessThan(scrollBox!.y + 80)

    // Cancel new form
    await sourceForm.getByRole('button', { name: '取消' }).click()
    await expect(sourceForm).not.toBeVisible()

    // 2. Scroll to bottom again and click "编辑资料源" on the bottom card
    const scrollBeforeEdit = await sourceScroll.evaluate(el => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
      return el.scrollTop
    })
    expect(scrollBeforeEdit).toBeGreaterThan(0)

    const lastCard = manager.locator('.source-card').last()
    const lastCardTitle = (await lastCard.locator('.source-card-title').textContent())?.trim() ?? ''
    expect(lastCardTitle.length).toBeGreaterThan(0)

    await lastCard.getByRole('button', { name: '更多操作' }).click()
    await page.getByRole('menuitem', { name: /编辑资料源/ }).click()

    await expect(sourceForm).toBeVisible()
    await expect(nameInput).toBeFocused()
    await expect(nameInput).toHaveValue(lastCardTitle)

    await expect
      .poll(async () => sourceScroll.evaluate(el => el.scrollTop), { timeout: 3000 })
      .toBe(0)

    const [scrollBoxEdit, formBoxEdit] = await Promise.all([sourceScroll.boundingBox(), sourceForm.boundingBox()])
    expect(scrollBoxEdit).not.toBeNull()
    expect(formBoxEdit).not.toBeNull()
    expect(formBoxEdit!.y).toBeGreaterThanOrEqual(scrollBoxEdit!.y - 2)
    expect(formBoxEdit!.y).toBeLessThan(scrollBoxEdit!.y + 80)

    await sourceForm.getByRole('button', { name: '取消' }).click()
    await expect(sourceForm).not.toBeVisible()

    // 3. Verify left shelf create & delete scroll into view and focus without jumping
    const sidebar = manager.locator('.shelf-sidebar')
    await manager.getByRole('button', { name: '新建书架' }).click()
    const shelfInput = manager.getByLabel('新书架名称')
    await expect(shelfInput).toBeVisible()
    await expect(shelfInput).toBeFocused()
    const shelfName = `测试书架_${suffix}`
    await shelfInput.fill(shelfName)
    await sidebar.getByRole('button', { name: '创建' }).click()
    const shelfRow = sidebar.locator('.shelf-row-wrap', { hasText: shelfName })
    await expect(shelfRow).toBeVisible()

    await shelfRow.hover()
    await shelfRow.getByRole('button', { name: `删除「${shelfName}」` }).click()
    const deleteConfirm = shelfRow.locator('.shelf-delete-confirm')
    await expect(deleteConfirm).toBeVisible()
    const [sidebarBox, deleteBox] = await Promise.all([sidebar.boundingBox(), deleteConfirm.boundingBox()])
    expect(sidebarBox).not.toBeNull()
    expect(deleteBox).not.toBeNull()
    expect(deleteBox!.y).toBeGreaterThanOrEqual(sidebarBox!.y - 2)
    expect(deleteBox!.y + deleteBox!.height).toBeLessThanOrEqual(sidebarBox!.y + sidebarBox!.height + 2)
    await deleteConfirm.getByRole('button', { name: '取消' }).click()

    // 4. Verify cross-tab switch resets .dialog-body scrollTop to 0
    const dialogBody = manager.locator('.dialog-body')
    await manager.getByRole('tab', { name: 'MCP 服务' }).click()
    await expect(manager.locator('.mcp-panel')).toBeVisible()

    // Ensure .dialog-body is scrolled down (force overflow if tall viewport)
    const bodyScrollBefore = await dialogBody.evaluate(el => {
      if (el.scrollHeight <= el.clientHeight) {
        const spacer = document.createElement('div')
        spacer.dataset.testScrollSpacer = '1'
        spacer.style.height = '1600px'
        el.appendChild(spacer)
      }
      el.scrollTop = 320
      return el.scrollTop
    })
    expect(bodyScrollBefore).toBeGreaterThan(0)

    await manager.getByRole('tab', { name: /回收站/ }).click()
    const bodyScrollAfter = await dialogBody.evaluate(el => el.scrollTop)
    expect(bodyScrollAfter).toBe(0)
  })
})
