import { test, expect, type APIRequestContext, type Page } from '@playwright/test'

async function confirmDialog(page: Page, accept = true) {
  const dlg = page.getByRole('alertdialog')
  await expect(dlg).toBeVisible()
  if (accept) {
    await dlg.locator('.confirm-actions button').last().click()
  } else {
    await dlg.getByRole('button', { name: '取消' }).click()
  }
}

async function mcpRpc(
  request: APIRequestContext,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  id = 1,
) {
  return request.post('/mcp', {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    },
  })
}

test('MCP settings panel: status toggle, token visibility & rotation, client snippets, and live tool catalog', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()

  await dialog.getByRole('tab', { name: /MCP 服务/ }).click()
  const panel = dialog.locator('.mcp-panel')
  await expect(panel).toBeVisible()

  // Initial config loaded: enabled, masked token, endpoint URL, 27 tools
  await expect(panel.locator('.mcp-status-badge')).toHaveText('运行中')
  await expect(panel.locator('.mcp-endpoint-row')).toContainText('/mcp')

  const tokenBox = panel.getByTestId('mcp-token-value')
  await expect(tokenBox).toContainText('ll_mcp_')
  await expect(tokenBox).toContainText('••••••••••••')

  // Reveal and hide token
  await panel.getByRole('button', { name: '显示', exact: true }).click()
  const initialToken = (await tokenBox.textContent())?.trim() || ''
  expect(initialToken).toMatch(/^ll_mcp_[A-Za-z0-9_-]{20,}$/)
  expect(initialToken).not.toContain('•')

  await panel.getByRole('button', { name: '隐藏', exact: true }).click()
  await expect(tokenBox).toContainText('••••••••••••')

  // Copying JSON snippet while token is masked must copy the REAL full token (never bullets)
  await page.evaluate(() => {
    ;(window as unknown as { __copiedTexts?: string[] }).__copiedTexts = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          ;(window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.push(text)
        },
      },
    })
  })
  const maskedSnippet = panel.getByTestId('mcp-snippet-code')
  await expect(maskedSnippet).toContainText('••••••••••••')
  await panel.getByRole('button', { name: '复制 JSON 配置' }).click()
  const copiedWhenMasked = await page.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1) || '',
  )
  expect(copiedWhenMasked).toContain(initialToken)
  expect(copiedWhenMasked).not.toContain('••••')

  // Toggle MCP service off -> status badge updates and /mcp returns 403
  const switchBtn = panel.getByRole('switch', { name: '启用 MCP 服务' })
  await expect(switchBtn).toHaveAttribute('aria-checked', 'true')
  await switchBtn.click()
  await expect(switchBtn).toHaveAttribute('aria-checked', 'false')
  await expect(panel.locator('.mcp-status-badge')).toHaveText('已停用')
  await expect(page.locator('.toast-item').first()).toContainText('已停用 MCP 服务')

  const disabledResp = await mcpRpc(request, initialToken, 'ping')
  expect(disabledResp.status()).toBe(403)

  // Toggle MCP service back on -> /mcp accepts ping
  await switchBtn.click()
  await expect(switchBtn).toHaveAttribute('aria-checked', 'true')
  await expect(panel.locator('.mcp-status-badge')).toHaveText('运行中')
  const enabledResp = await mcpRpc(request, initialToken, 'ping')
  expect(enabledResp.status()).toBe(200)

  // Rotate token: cancel keeps old token, confirm rotates and invalidates old token (401)
  await panel.getByRole('button', { name: '重新生成密钥' }).click()
  await confirmDialog(page, false)
  const stillValidResp = await mcpRpc(request, initialToken, 'ping')
  expect(stillValidResp.status()).toBe(200)

  await panel.getByRole('button', { name: '重新生成密钥' }).click()
  await confirmDialog(page, true)
  await expect(page.locator('.toast-item').first()).toContainText('已重新生成访问密钥')

  const rotatedToken = (await tokenBox.textContent())?.trim() || ''
  expect(rotatedToken).toMatch(/^ll_mcp_[A-Za-z0-9_-]{20,}$/)
  expect(rotatedToken).not.toBe(initialToken)

  const oldTokenResp = await mcpRpc(request, initialToken, 'ping')
  expect(oldTokenResp.status()).toBe(401)
  const newTokenResp = await mcpRpc(request, rotatedToken, 'ping')
  expect(newTokenResp.status()).toBe(200)

  // Switch between Streamable HTTP and Stdio config snippets
  const snippetCode = panel.getByTestId('mcp-snippet-code')
  await expect(snippetCode).toContainText('"Authorization":')
  await expect(snippetCode).toContainText('/mcp')
  await expect(snippetCode).toContainText(rotatedToken)

  await panel.getByRole('tab', { name: 'Stdio 本地桥接' }).click()
  await expect(snippetCode).toContainText('"command": "python3"')
  await expect(snippetCode).toContainText('server.mcp_stdio')
  await expect(snippetCode).toContainText('"PYTHONPATH":')
  await expect(snippetCode).toContainText('"cwd":')
  await expect(snippetCode).not.toContainText('/path/to/learning-library')
  await expect(snippetCode).toContainText('LEARNING_LIBRARY_MCP_TOKEN')
  await expect(snippetCode).toContainText(rotatedToken)

  await panel.getByRole('tab', { name: /Streamable HTTP/ }).click()
  await expect(snippetCode).toContainText('"url":')

  const catalog = await (await mcpRpc(request, rotatedToken, 'tools/list')).json()
  const toolCount = catalog.result.tools.length
  expect(toolCount).toBeGreaterThanOrEqual(43)
  await expect(panel.locator('.mcp-card').last().locator('.dialog-tab-badge')).toHaveText(String(toolCount))
  await expect(panel.locator('.mcp-tool-group')).toHaveCount(5)
  await expect(panel).toContainText('知识库与书架管理')
  await panel.getByRole('button', { name: '展开全部' }).click()
  await expect(panel.locator('.mcp-tool-row')).toHaveCount(toolCount)
  await expect(panel).toContainText('list_source_groups')
  await expect(panel).toContainText('create_source_group')
  await expect(panel).toContainText('update_source_group')
  await expect(panel).toContainText('delete_source_group')
  await expect(panel).toContainText('set_source_group')
  await expect(panel).toContainText('set_source_pinned')
  await expect(panel).toContainText('batch_create_chapters')
  await expect(panel).toContainText('get_authoring_guide')
})

test('E2E: MCP tools/call creates source + Mermaid/KaTeX/Theorem chapter and frontend renders all blocks cleanly', async ({
  page,
  request,
}) => {
  const cfgResp = await request.get('/api/mcp/config')
  expect(cfgResp.ok()).toBe(true)
  const cfg = (await cfgResp.json()) as { enabled: boolean; token: string }
  if (!cfg.enabled) {
    await request.put('/api/mcp/config', { data: { enabled: true } })
  }
  const token = cfg.token
  const tempSourceId = `mcp-e2e-${Date.now()}`
  const tempSourceName = 'MCP 端到端临时知识库'

  try {
    // 1. Create temporary source via MCP JSON-RPC tools/call
    const createSourceRes = await mcpRpc(
      request,
      token,
      'tools/call',
      {
        name: 'create_source',
        arguments: {
          id: tempSourceId,
          name: tempSourceName,
          description: 'Playwright MCP 端到端渲染验证（测试结束后自动清理）',
        },
      },
      10,
    )
    expect(createSourceRes.status()).toBe(200)
    const createSourceJson = await createSourceRes.json()
    expect(createSourceJson.error).toBeUndefined()
    expect(createSourceJson.result?.isError).not.toBe(true)

    // 2. Write chapter with Mermaid flowchart + KaTeX formula + Theorem callout
    const markdown = [
      '# MCP 自动化写作验证',
      '',
      '本章节由 MCP `create_chapter` 写入，包含流程图、数学公式与定理提示框。',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[输入张量] --> B[线性变换]',
      '  B --> C[激活函数]',
      '```',
      '',
      '行内公式 $E = mc^2$ 与块级公式：',
      '',
      '$$',
      '\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} (y_i - \\hat{y}_i)^2',
      '$$',
      '',
      '> [!theorem] 梯度下降收敛定理',
      '> 当目标函数 $f$ 为 $L$-光滑凸函数且步长满足 $0 < \\eta \\le \\frac{1}{L}$ 时，梯度下降序列单调递减。',
      '',
    ].join('\n')

    const createChapterRes = await mcpRpc(
      request,
      token,
      'tools/call',
      {
        name: 'create_chapter',
        arguments: {
          source_id: tempSourceId,
          title: 'MCP 富文本渲染测试',
          content: markdown,
          format: 'markdown',
        },
      },
      11,
    )
    expect(createChapterRes.status()).toBe(200)
    const createChapterJson = await createChapterRes.json()
    expect(createChapterJson.error).toBeUndefined()
    expect(createChapterJson.result?.isError).not.toBe(true)

    // 3. Reload frontend, switch to the temporary source, open chapter, assert Mermaid + KaTeX + Theorem callout
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')
    await page.getByRole('button', { name: '切换资料源' }).click()
    await page.getByRole('menuitemradio', { name: new RegExp(tempSourceName) }).click()

    await page.getByRole('button', { name: 'MCP 富文本渲染测试', exact: true }).click()

    const snapshot = page.locator('.snapshot')
    await expect(snapshot).toContainText('MCP 自动化写作验证')

    // Assert Mermaid diagram rendered an SVG
    const mermaidBlock = snapshot.locator('.rich-mermaid')
    await expect(mermaidBlock).toBeVisible()
    await expect(mermaidBlock.locator('svg').first()).toBeVisible({ timeout: 15_000 })

    // Assert KaTeX inline & display formulas rendered
    await expect(snapshot.locator('.katex').first()).toBeVisible()
    await expect(snapshot.locator('.katex-display').first()).toBeVisible()

    // Assert Theorem callout block rendered
    const theoremCallout = snapshot.locator('.rich-callout[data-callout="theorem"]')
    await expect(theoremCallout).toBeVisible()
    await expect(theoremCallout).toContainText('梯度下降收敛定理')
  } finally {
    // 4. Clean up temporary knowledge base so user data is never polluted
    await mcpRpc(
      request,
      token,
      'tools/call',
      { name: 'archive_source', arguments: { source_id: tempSourceId } },
      12,
    ).catch(() => null)
    await mcpRpc(
      request,
      token,
      'tools/call',
      { name: 'purge_source', arguments: { source_id: tempSourceId, confirm: true } },
      13,
    ).catch(() => null)
  }
})
