/** Browser interleavings for the temporary, topped-up RL-0604 in ui_smoke.cjs. */
const assert = require("node:assert/strict");
const fs = require("node:fs");

module.exports = async function checkWindows(ctx, src, errors) {
  const button = (p, name) =>
    p.getByRole("button", { name, exact: true }).first();
  const click = (p, name) => button(p, name).click();
  const page = async () => {
    const p = await ctx.newPage();
    p.setDefaultTimeout(10000);
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(src);
    await p.getByLabel("切换结算批次").selectOption("RL-0604");
    await click(p, "06 / 05");
    return p;
  };
  const post = (p, path) =>
    p.waitForResponse(
      (r) => r.url().endsWith(path) && r.request().method() === "POST",
    );

  // Replace the invoice exactly between the assistant's read and the
  // suggestion write. A rejected proposal must never publish the old report.
  const reader = await page();
  const proposal = await page();
  let unexpected = 0;
  for (const p of [reader, proposal]) p.on("download", () => unexpected++);
  await click(reader, "发票税额和申报一致吗？");
  await reader.locator(".response").getByText(/2\.14/).first().waitFor();
  const gate = Promise.withResolvers();
  await proposal.route("**/RL-0604/copilot", async (route) => {
    if (route.request().method() === "POST") await gate.promise;
    await route.continue();
  });
  const pending = proposal.waitForRequest(
    (r) => r.method() === "POST" && r.url().endsWith("/copilot"),
  );
  const result = post(proposal, "/copilot");
  await click(proposal, "生成处理方案");
  await pending;
  const writer = await page();
  try {
    assert.equal(await proposal.locator(".response").count(), 0);
    await click(writer, "导入 CSV");
    const header = fs
      .readFileSync("samples/seed.csv", "utf8")
      .split(/\r?\n/)[0];
    await writer.locator("input[type=file]").setInputFiles({
      name: "correction.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        header +
          "\ninvoice,RL-0604,FP-604-C,2026-06-05,,,,,,,40000,2050,active,FP-604-B\n",
      ),
    });
    const imported = post(writer, "/api/import");
    await click(writer, "校验并导入");
    assert.equal((await imported).status(), 200);
  } finally {
    gate.resolve();
  }
  assert.equal((await result).status(), 409);
  await proposal.locator(".agent .error").waitFor();
  assert.equal(await proposal.locator(".response").count(), 0);
  await click(reader, "保存本次调查");
  await reader
    .locator(".agent")
    .getByText(/已停止导出/)
    .waitFor();
  assert.equal(await button(reader, "保存本次调查").count(), 0);
  await click(reader, "导出底稿");
  await reader
    .locator(".documents")
    .getByText(/已停止导出/)
    .waitFor();
  await Promise.all([reader.close(), proposal.close(), writer.close()]);
  assert.equal(unexpected, 0);

  // An ordinary manual form that was opened before a new decision may
  // not discard that decision. Only the refreshed preparer can submit.
  const editor = await page(),
    old = await page();
  await click(old, "提交复核");
  await click(editor, "生成处理方案");
  await click(editor, "修改建议");
  const note = "复核票面金额和更正关系";
  await editor.getByLabel("反馈分类").selectOption("amount");
  await editor.getByLabel("处理说明").fill(note);
  await click(editor, "确认修改");
  await editor
    .locator(".copilot")
    .getByText(/草稿已生成/)
    .first()
    .waitFor();
  const manual = post(old, "/submit");
  await click(old, "确认提交");
  assert.equal((await manual).status(), 409);
  await old
    .locator("dialog")
    .getByText(/刷新账套/)
    .waitFor();
  await click(old, "取消");
  await click(editor, "提交复核");
  await click(editor, "确认提交");
  await click(editor.locator("main"), "切换为复核人");
  await click(editor, "复核入账");
  await editor.locator("dialog").getByText(note).waitFor();
  await click(editor, "取消");
  await click(editor, "退回");
  await editor.locator("textarea").fill("重新核对回单");
  await click(editor, "退回修改");
  await editor.locator(".pagebar .pill.draft").waitFor();

  // Evidence IDs are unchanged after a return. A fresh investigation from
  // the stale draft view must not create a task in the new revision.
  const outdated = post(old, "/copilot");
  await click(old, "生成处理方案");
  assert.equal((await outdated).status(), 409);
  await old
    .locator(".agent")
    .getByText(/草稿版本已变更/)
    .waitFor();
  assert.equal(await old.locator(".response").count(), 0);
  await old.close();

  // Confirm different categories in two windows. Counts and cases must
  // be replaced together, even if one window loaded before the other task.
  await click(editor, "Agent 评测");
  await click(editor, "人工反馈");
  await editor.getByText(note, { exact: true }).waitFor();
  const count = async (p) =>
    Number(
      (await p.locator(".fb-counts b").first().innerText()).match(/\d+/)[0],
    );
  const before = await count(editor);
  const preparer = await page();
  await click(preparer, "生成处理方案");
  await click(preparer, "拒绝建议");
  await preparer.getByLabel("反馈分类").selectOption("other");
  const reason = "合成回归补充核查";
  await preparer.getByLabel("处理说明").fill(reason);
  await click(preparer, "确认拒绝");
  await preparer
    .locator(".copilot")
    .getByText(/此建议已结束/)
    .waitFor();
  const reviewer = await page();
  await reviewer.locator("button.switch").click();
  await reviewer.locator('button.switch[title="切换为制单人"]').waitFor();
  await click(reviewer, "Agent 评测");
  await click(reviewer, "人工反馈");
  async function confirm(p, match) {
    const row = p.locator(".fb-line").filter({ hasText: match });
    await click(row, "核对样例");
    await click(p, "确认加入回归集");
    await row.getByText("已确认").waitFor();
  }
  await confirm(reviewer, reason);
  await confirm(editor, note);
  assert.equal(await count(editor), before + 1);
  await editor.getByText(reason, { exact: true }).waitFor();
  await editor.getByText("4 题", { exact: true }).waitFor();
  await click(editor, "运行反馈回归");
  await editor.getByText("反馈回归 4 / 4 通过").waitFor({ timeout: 20000 });
  await editor.close();
  await reviewer.close();

  // Keep the journal open during reversal. The old revision number
  // alone cannot distinguish a two-voucher batch from a reversed one.
  await click(preparer, "提交复核");
  await click(preparer, "确认提交");
  await click(preparer.locator("main"), "切换为复核人");
  await click(preparer, "复核入账");
  await click(preparer, "确认入账");
  await preparer.getByText(/记账凭证.*2/).waitFor();
  const journal = await page();
  journal.on("download", () => unexpected++);
  await click(journal, "凭证与审计");
  await journal.locator(".journal article").nth(1).waitFor();
  await click(preparer, "对账工作台");
  await click(preparer, "冲正");
  await preparer.locator("textarea").fill("合成冲正验证");
  await click(preparer, "冲正凭证");
  await preparer.getByText(/记账凭证.*4/).waitFor();
  await click(journal, "导出凭证");
  await journal
    .locator(".journal")
    .getByText(/已停止导出/)
    .waitFor();
  assert.ok(await button(journal, "导出凭证").isDisabled());
  await click(journal, "刷新账套");
  await journal.locator(".journal article").nth(3).waitFor();
  assert.equal(unexpected, 0);
  const download = journal.waitForEvent("download");
  await click(journal, "导出凭证");
  const data = fs.readFileSync(await (await download).path(), "utf8");
  const vouchers = new Set(
    [...data.matchAll(/"RL-0604","([^"]+)","(?:入账|冲正)"/g)].map((m) => m[1]),
  );
  assert.equal(vouchers.size, 4);
  assert.match(data, /"冲正"/);
  await preparer.close();
  await journal.close();
  console.log(
    "Concurrent windows passed: stale exports, draft/decision guards, feedback 4/4, reversal 2 -> 4",
  );
};
