export async function selectCategorySource(page, name) {
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "分类", exact: true }).click();
  await page.getByRole("navigation", { name: "分类片源" }).getByRole("button", { name, exact: true }).click();
}
export async function openRecommendations(page, name) {
  await selectCategorySource(page, name);
  await page.getByRole("button", { name: `推荐分区 · ${name}`, exact: true }).click();
}
export const installedTab = page => page.getByRole("navigation", { name: "插件中心分栏" }).getByRole("button", { name: /^已安装/ }).click();
export const importTab = page => page.getByRole("navigation", { name: "插件中心分栏" }).getByRole("button", { name: /^导入与(列表)?订阅$/ }).click();

export async function playerPanel(page, panel) {
  const heading = page.locator('.legacy-panel-heading');
  const titleMap = { 详情: '作品详情', 选集: '选集', 评论: '评论', 播放设置: '画质与线路', '画质与线路': '画质与线路' };
  const targetTitle = titleMap[panel] || panel;
  if (await heading.count()) {
    const currentTitle = await heading.locator('h2').textContent().catch(() => '');
    if (currentTitle?.trim() === targetTitle) return;
    const directTab = heading.getByRole('button', { name: panel, exact: true });
    if (await directTab.count()) { await directTab.click(); return; }
  }
  if (panel === '选集') {
    await page.getByRole('button', { name: '选集', exact: true }).click();
    return;
  }
  if (panel === '播放设置' || panel === '画质与线路') {
    if (!await page.locator('.hg-more-shortcuts').isVisible().catch(() => false)) {
      await page.getByRole('button', { name: '更多', exact: true }).click();
    }
    await page.locator('.hg-more-shortcuts').getByRole('button', { name: '画质与线路', exact: true }).click();
    return;
  }
  if (panel === '详情') {
    if (!await page.locator('.hg-more-shortcuts').isVisible().catch(() => false)) {
      await page.getByRole('button', { name: '更多', exact: true }).click();
    }
    await page.locator('.hg-more-shortcuts').getByRole('button', { name: '作品详情', exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: panel, exact: true }).click();
}
export async function chooseEpisode(page, name) {
  await playerPanel(page, '选集');
  await page.getByRole('button', {name, exact: true}).click();
  await playerPanel(page, '播放设置');
}
