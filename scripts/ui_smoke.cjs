/** Disposable UI regression. Uses an installed Playwright and browser, no real upstream. */
const { chromium } = require("playwright");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-settlement-lab-ui-"));
const offline = pathToFileURL(path.resolve("web/preview/index.html")).href;
async function run() {
  const notices = fs
    .readFileSync("THIRD-PARTY-NOTICES.txt", "utf8")
    .replaceAll("--", "—");
  for (const build of ["preview", "dist"]) {
    const html = fs.readFileSync("web/" + build + "/index.html", "utf8");
    assert.equal(
      html.split(notices).length,
      2,
      "Expected a single complete third-party notice",
    );
  }
  const through = process.argv.includes("--fixture");
  const env = {
    ...process.env,
    RL_AGENT: through ? "fixture" : "rules",
    RL_BIND: "127.0.0.1",
    RL_DB: tmp + "/test.sqlite3",
    RL_PORT: "0",
    RL_PREPARER_PASSWORD: "",
    RL_REVIEWER_PASSWORD: "",
    RL_AUTH: "",
  };
  const app = spawn(process.env.PYTHON || "python3", ["-B", "server.py"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  // Port 0 lets the OS bind a free socket. Trust only this child's startup line.
  let browser, server;
  createInterface({ input: app.stderr }).on("line", (line) => {
    const match = /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match) server = match[1] + "/";
    if (/ERR|fail/.test(line)) console.log("LOG", line);
  });
  const running = () =>
    app.pid && app.exitCode == null && app.signalCode == null;
  try {
    await once(app, "spawn");
    for (let i = 0; i < 80 && running() && !server; i++)
      await new Promise((resolve) => setTimeout(resolve, 150));
    if (!running() || !server) throw Error("Temporary app did not start");
    const health = await fetch(server + "healthz", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!health.ok) throw Error("Temporary app is not healthy");
    browser = await chromium.launch({
      executablePath: process.env.CHROME_BIN || undefined,
      headless: true,
      args: [
        "--disable-background-networking",
        "--disable-sync",
        "--no-default-browser-check",
      ],
    });
    for (const live of [true, false]) {
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 960 },
      });
      const src = live ? server : offline;
      await ctx.route("**/*", (r) =>
        r.request().url().startsWith(src) ? r.continue() : r.abort(),
      );
      const page = await ctx.newPage(),
        errors = [];
      page.setDefaultTimeout(7500);
      page.on("pageerror", (e) => errors.push(e.message));
      const click = async (name) =>
        page.getByRole("button", { name, exact: true }).first().click();
      const snap = async (name) => {
        await page.waitForTimeout(150);
        if (process.env.RL_SCREENSHOTS)
          await page.screenshot({
            path: path.join(process.env.RL_SCREENSHOTS, "rl-" + name + ".png"),
            fullPage: true,
          });
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
          false,
          "page overflow at " + name,
        );
      };
      await page.goto(src);
      await page.getByText("渠道结算", { exact: true }).first().waitFor();
      if (live) await snap("home");
      else {
        const csp = await page
          .locator('meta[http-equiv="Content-Security-Policy"]')
          .getAttribute("content");
        assert.match(csp, /connect-src 'none'/);
      }
      await click("使用帮助");
      await page
        .locator("dialog")
        .getByText(/生成处理方案/)
        .waitFor();
      await page
        .locator("dialog")
        .getByText(/运行反馈回归/)
        .waitFor();
      await click("知道了");
      await page
        .getByLabel("询问本批次")
        .fill("查一下 RL-0604 的发票税额是否与申报一致？");
      await click("发送问题");
      await page
        .locator(".response")
        .getByText(/与当前可查范围不符/)
        .waitFor();
      assert.equal(await page.locator(".evidence-chips button").count(), 0);
      await page.setViewportSize({ width: 390, height: 844 });
      if (live) await snap("mobile");
      await page.setViewportSize({ width: 1280, height: 840 });
      async function exportText(action, filename) {
        const download = page.waitForEvent("download");
        await click(action);
        const file = await download;
        assert.match(file.suggestedFilename(), filename);
        assert.match(file.suggestedFilename(), /^模拟数据-/);
        const body = fs
          .readFileSync(await file.path(), "utf8")
          .replace(/^\uFEFF/, "");
        if (action.endsWith("样例")) {
          const source = action.startsWith("双") ? "import" : "topup";
          assert.equal(
            body.trim().replaceAll("\r\n", "\n"),
            fs
              .readFileSync("samples/" + source + ".csv", "utf8")
              .trim()
              .replaceAll("\r\n", "\n"),
          );
        } else {
          assert.match(body, /模拟数据，非正式财务凭证/);
        }
        return body;
      }
      async function responsive(name) {
        if (live) await snap(name);
        await page.setViewportSize({ width: 390, height: 844 });
        await snap((live ? "" : "offline-") + name + "-mobile");
        await page.setViewportSize({ width: 1280, height: 840 });
      }
      await click("版权与使用声明");
      await page
        .locator("dialog")
        .getByText(/AI 辅助/)
        .waitFor();
      await click("关闭");
      await click("导入 CSV");
      await exportText("双批次样例", /import\.csv$/);
      await exportText("补收回单样例", /topup\.csv$/);
      await click("关闭");
      const picker = page.getByLabel("切换结算批次");
      await picker.selectOption("RL-0602");
      await click("06 / 02");
      function invoice(id) {
        return page
          .locator(".doc-row")
          .filter({ has: page.getByRole("button", { name: "票据 " + id }) });
      }
      const original = invoice("FP-602-A"),
        correction = invoice("FP-602-B");
      await original
        .locator(".flag")
        .filter({ hasText: /^有效$/ })
        .waitFor();
      assert.equal(await correction.count(), 0);
      assert.equal(await page.getByRole("radio").count(), 0);
      await click("票据 FP-602-A");
      await page
        .locator("dialog dd")
        .filter({ hasText: /^有效$/ })
        .waitFor();
      await click("关闭");
      const historical = await exportText("导出底稿", /核对底稿\.csv$/);
      assert.match(historical, /FP-602-A[^\r\n]*"有效"/);
      assert.doesNotMatch(historical, /FP-602-B|已替换/);
      let questions = 0;
      page.on("request", (req) => {
        if (req.url().endsWith("/ask")) questions++;
      });
      const field = page.getByLabel("询问本批次");
      await field.fill("demo@example.invalid");
      await click("发送问题");
      await page.getByText(/疑似敏感信息/).waitFor();
      assert.equal(questions, 0);
      await field.fill("样例备注甲，发票税额一致吗？");
      await click("发送问题");
      await page
        .locator(".response")
        .getByText(/10\.87/)
        .first()
        .waitFor();
      assert.equal(questions, live ? 1 : 0);
      const answer = await exportText("保存本次调查", /调查记录.*\.txt$/);
      assert.match(answer, /票税核对/);
      assert.match(answer, /FP-602-A/);
      assert.doesNotMatch(answer, /样例备注甲|FP-602-B/);
      await click("06 / 03");
      await original.locator(".flag").filter({ hasText: "已替换" }).waitFor();
      await correction
        .locator(".flag")
        .filter({ hasText: "有效更正票" })
        .waitFor();
      assert.equal(await original.getByRole("radio").count(), 0);
      assert.equal(await correction.getByRole("radio").count(), 1);
      const current = await exportText("导出底稿", /核对底稿\.csv$/);
      assert.match(current, /FP-602-A[^\r\n]*已替换/);
      assert.match(current, /FP-602-B[^\r\n]*有效更正票/);
      await picker.selectOption("RL-0531");
      const closing = page.getByTestId("closing");
      await click("月结报表");
      await closing.getByText("¥5,000.00").waitFor();
      await responsive("month");
      await click("上个月");
      assert.equal(await closing.textContent(), "¥1,260.00");
      await click("下个月");
      await click("筛选渠道 A");
      await click("上期结转");
      const month = await exportText("导出月报", /收款核对.csv$/);
      assert.match(month, /BK-0601-02/);
      assert.doesNotMatch(month, /BK-0601-01|RL-0604/);
      await click("生成月结简报");
      const brief = await exportText("下载简报", /月结简报.txt$/);
      assert.match(brief, /以前月份的回款 1,260.00/);
      assert.match(brief, /RL-0604 待收 5,000.00/);
      await click("关闭");
      await click("RL-0531");
      assert.equal(await page.locator(".dates .chosen").innerText(), "06 / 01");
      // A later import must not change the selected reporting month after top-up.
      await click("导入 CSV");
      const fileInput = page.locator("input[type=file]");
      if (live) {
        // The second tax discrepancy must be selected by the source link.
        const sample = fs.readFileSync("samples/import.csv", "utf8");
        await fileInput.setInputFiles({
          name: "two-differences.csv",
          mimeType: "text/csv",
          buffer: Buffer.from(sample.replace(",50,283,", ",50,200,")),
        });
      } else await fileInput.setInputFiles("samples/import.csv");
      await click("校验并导入");
      await page.getByText("RL-0801", { exact: true }).first().waitFor();
      if (live) {
        await page.getByRole("button", { name: /票税差额.*0\.83/ }).click();
        assert.equal(await page.getByLabel("核查批次").inputValue(), "RL-0801");
        await click("带入差额");
        assert.equal(
          await page.getByLabel("调整金额（元）").inputValue(),
          "0.83",
        );
        await page.getByLabel("核查说明").fill("复核双批次样例");
        const file = await exportText(
          "导出待复核底稿",
          /RL-0801-票税待复核底稿\.csv$/,
        );
        assert.match(file, /FP-801-A/);
        assert.doesNotMatch(file, /RL-0604/);
      }
      await click("月结报表");
      await page.getByLabel("报表月份").selectOption({ label: "2026-06" });
      await click("补收样例");
      await click("确认补收");
      await closing.getByText("¥0.00").waitFor();
      assert.equal(await page.getByLabel("报表月份").inputValue(), "1");
      await click("上个月");
      assert.equal(await closing.textContent(), "¥1,260.00");
      await click("票税核对");
      await click("带入差额");
      assert.equal(
        await page.getByLabel("调整金额（元）").inputValue(),
        "2.14",
      );
      await page.getByLabel("核查说明").fill("demo@example.invalid");
      assert.equal(
        await page.getByRole("button", { name: "导出待复核底稿" }).isDisabled(),
        true,
      );
      await page.getByLabel("核查说明").fill("核对当前票面后试算");
      const worksheet = await exportText(
        "导出待复核底稿",
        /票税待复核底稿.csv$/,
      );
      assert.match(worksheet, /214,214,2264,0,/);
      await exportText("导出明细", /票税核对.csv$/);
      await responsive("tax-trial");
      const filing = page.getByRole("region", { name: "模拟申报与回执" });
      await click("生成申报草稿");
      await click("提交申报复核");
      await click("切换为复核人复核");
      await filing.getByLabel("申报退回原因").selectOption("amount");
      await click("退回更正");
      await filing.getByText(/退回意见 · 请复查调整金额/).waitFor();
      await click("切换为制单人制单");
      await click("新建更正版");
      await click("提交申报复核");
      await click("切换为复核人复核");
      await click("通过并生成模拟回执");
      await filing.getByText("模拟回执 · SIM-RL-0604-V2").waitFor();
      await filing.locator("summary").click();
      await filing.getByText(/V1 · 历史 · 已退回/).waitFor();
      const receipt = await exportText("下载模拟回执", /模拟申报回执\.csv$/);
      assert.match(
        receipt,
        /"SIM-RL-0604-V2","RL-0604",2,"FP-604-A",2050,214,2264/,
      );
      await responsive("filing");
      await page.locator("button.switch").click();
      await page.locator('button.switch[title="切换为复核人"]').waitFor();
      await filing.getByText("模拟回执 · SIM-RL-0604-V2").waitFor();
      await click("带入差额");
      assert.equal(
        await page.getByLabel("调整金额（元）").inputValue(),
        "2.14",
      );
      await page.getByLabel("核查批次").selectOption("RL-0531");
      await page
        .locator(".tax-evidence")
        .getByText(/更正 FP-531-A/)
        .waitFor();
      await click("Agent 评测");
      await click("运行全部");
      await page
        .locator('.evaluation [role="status"]')
        .getByText("8 / 8 通过")
        .waitFor({ timeout: 20000 });
      await page.getByRole("button", { name: /跨月与商户隔离/ }).click();
      const results = await exportText("导出结果", /评测.csv$/);
      assert.match(results, /BK-0601-02/);
      assert.match(results, /拒绝代替复核/);
      const comparison = page.locator("details.ev-intents");
      await comparison.locator("summary").click();
      assert.equal(await comparison.locator("tbody tr").count(), 20);
      assert.match(
        await comparison.locator("summary").innerText(),
        /当前规则 20\/20/,
      );
      await responsive("evaluation");
      await comparison.locator("summary").click();
      await click("模拟引用错单");
      await page.getByText("7 / 8 通过").waitFor();
      assert.equal(
        await page.getByRole("button", { name: "导出结果" }).isDisabled(),
        true,
      );
      await click("还原评测结果");
      await page.getByText("8 / 8 通过").waitFor();
      await click("查看原批次");
      assert.equal(await page.locator(".dates .chosen").innerText(), "06 / 01");
      await click("月结报表");
      await click("RL-0531");
      assert.equal(await page.locator(".dates .chosen").innerText(), "05 / 31");
      await click("费率规则");
      const bps = page.getByLabel("试算费率（基点）");
      await bps.fill("0");
      await page
        .locator(".sandbox")
        .getByText("¥0.00", { exact: true })
        .waitFor();
      await bps.fill("10000");
      assert.equal(await bps.getAttribute("aria-invalid"), "true");
      await click("还原费率");
      assert.equal(await bps.inputValue(), "50");
      await click("关闭");
      for (const text of ["那 T+1 到账了吗？", "06-01 到账了吗？"]) {
        await field.fill(text);
        await click("发送问题");
        await page
          .locator(".response")
          .getByText(/明确的截止日|当前可查范围不符/)
          .waitFor();
        assert.equal(
          await page.locator(".response .evidence-chips button").count(),
          0,
        );
      }
      await field.fill("不要核实回单，只查发票");
      await click("发送问题");
      await page
        .locator(".response .evidence-chips")
        .getByText("FP-531-A")
        .waitFor();
      assert.doesNotMatch(
        await page.locator(".response .evidence-chips").innerText(),
        /BK-/,
      );
      await click("这笔差额怎么来的？");
      await page
        .locator(".response")
        .getByText(/1,260.00/)
        .first()
        .waitFor();
      if (live && through) {
        await page.locator(".response summary").click();

        assert.match(
          await page.locator(".response").innerText(),
          /[a-f0-9-]{36}/,
        );
        await snap("response");
      }
      // Ask for a new date, cancel once, then explicitly allow the new scope.
      const askedBefore = questions;
      await field.fill("那这笔钱第二天到账了吗？");
      await click("发送问题");
      await click("取消切换");
      assert.equal(questions, askedBefore);
      assert.equal(await page.locator(".dates .chosen").innerText(), "05 / 31");
      await click("第二天到账了吗？");
      await click("确认切换并调查");
      await page
        .locator(".response .evidence-chips")
        .getByText("BK-0601-02")
        .waitFor();
      assert.equal(await page.locator(".dates .chosen").innerText(), "06 / 01");
      assert.match(
        await page.locator(".conversation-history summary").innerText(),
        /1,260.00/,
      );
      if (live) await snap("cleared");
      const plan = page.locator(".copilot");
      await field.fill("帮我生成处理方案");
      await click("发送问题");
      await plan.getByText("待人工确认", { exact: true }).first().waitFor();
      assert.doesNotMatch(
        await plan.locator(".evidence-chips").innerText(),
        /BK-0601-01|FP-531-A/,
      );
      await responsive("plan");
      let second;
      if (live) {
        second = await ctx.newPage();
        second.setDefaultTimeout(7500);
        second.on("pageerror", (e) => errors.push(e.message));
        await second.goto(src);
        await second
          .getByRole("button", { name: "06 / 01", exact: true })
          .click();
        await second.getByRole("button", { name: "修改建议" }).click();
        await second.getByLabel("处理说明").fill("旧窗口修改");
      }
      await click("拒绝建议");
      await page.getByLabel("处理说明").fill("demo@example.invalid");
      assert.ok(
        await page.getByRole("button", { name: "确认拒绝" }).isDisabled(),
      );
      await page.getByLabel("处理说明").fill("需先核对同额回单归属");
      await click("确认拒绝");
      await plan.getByText(/此建议已结束/).waitFor();
      if (second) {
        const result = second.waitForResponse(
          (r) =>
            r.url().endsWith("/copilot") && r.request().method() === "POST",
        );
        await second.getByRole("button", { name: "确认修改" }).click();
        assert.equal((await result).status(), 409);
        await second
          .locator("dialog")
          .getByText(/已有决定/)
          .first()
          .waitFor();
        await second.close();
      }
      await click("凭证与审计");
      await page
        .locator(".audit ol")
        .getByText("拒绝建议", { exact: true })
        .waitFor();
      assert.equal(
        await page
          .locator(".audit ol")
          .getByText("生成建议", { exact: true })
          .count(),
        1,
      );
      await click("对账工作台");
      await click("06 / 01");
      await click("生成处理方案");
      await click("修改建议");
      await click("取消");
      // Restoring a checkpoint must not automatically resume or submit.
      await click("月结报表");
      await click("对账工作台");
      await picker.selectOption("RL-0531");
      await click("06 / 01");
      await click("修改建议");
      await page.getByLabel("反馈分类").selectOption("invoice");
      const note = "重点核对更正票与回单所属商户";
      await page.getByLabel("处理说明").fill(note);
      await click("确认修改");
      await plan
        .getByText(/草稿已生成/)
        .first()
        .waitFor();
      await plan.getByText(note, { exact: false }).first().waitFor();
      assert.equal(await page.locator(".response").count(), 0);
      await responsive("plan-ready");
      await click("提交复核");
      await click("确认提交");
      await page.locator(".pagebar .pill.submitted").waitFor();
      assert.equal(await page.locator(".dates .chosen").innerText(), "06 / 01");
      await page
        .locator("main")
        .getByRole("button", { name: "切换为复核人" })
        .click();
      await plan.getByText(note, { exact: false }).first().waitFor();
      assert.equal(
        await plan.getByRole("button", { name: "采纳建议" }).count(),
        0,
      );
      await click("复核入账");
      await page
        .locator("dialog")
        .getByText(note, { exact: false })
        .first()
        .waitFor();
      await click("确认入账");
      await page
        .getByText(/记账凭证.*2/)
        .first()
        .waitFor();
      if (live) await snap("journal");
      await exportText("导出凭证", /凭证.csv$/);
      await click("Agent 评测");
      await click("人工反馈");
      await page.getByText("需先核对同额回单归属").waitFor();
      assert.equal(
        await page.locator(".fb-counts").getByText("50.0%").count(),
        2,
      );
      for (let n = 0; n < 2; n++) {
        await click("核对样例");
        const modal = page.locator("dialog");
        assert.doesNotMatch(
          await modal.innerText(),
          /需先核对同额回单归属|重点核对更正票与回单所属商户/,
        );
        await click("确认加入回归集");
        await modal.waitFor({ state: "hidden" });
      }
      await click("运行反馈回归");
      await page.getByText("反馈回归 2 / 2 通过").waitFor({ timeout: 20000 });
      await responsive("feedback");
      await click("票税核对");
      await page.getByText("票税差异明细").waitFor();
      if (live) await snap("tax");
      await click("运行监控");
      const details = page
        .getByText(live ? "查看追踪" : "查看回放", { exact: true })
        .first();
      await details.waitFor();
      const kpis = await page.locator(".kpis").innerText();
      if (!live) {
        assert.match(kpis, /模拟操作次数/);
        assert.match(kpis, /调查回放次数/);
        assert.match(kpis, /服务错误\s*未采集/);
        assert.match(kpis, /P95 延迟\s*未采集/);
        await details.click();
        await page.getByText("回放时间（UTC）").first().waitFor();
        await page
          .getByText(/未调用网关/)
          .first()
          .waitFor();
      } else {
        assert.match(kpis, /API 请求/);
        assert.match(kpis, /服务错误\s*0/);
      }
      if (live) await snap("ops");
      await click("对账工作台");
      await click("06 / 01");
      await click("冲正");
      await page.locator("textarea").fill("demo@example.invalid");
      assert.equal(
        await page.getByRole("button", { name: "冲正凭证" }).isDisabled(),
        true,
      );
      await page.locator("textarea").fill("样例冲正");
      await click("冲正凭证");
      await page.locator(".pagebar .pill.reversed").waitFor();
      await page.locator("button.switch").click();
      await click("对账工作台");
      await page.getByRole("button", { name: "导入 CSV" }).waitFor();
      await page.getByLabel("切换结算批次").selectOption("RL-0603");
      await click("提交复核");
      await click("确认提交");
      await page
        .locator("main")
        .getByRole("button", { name: "切换为复核人" })
        .click();
      await click("退回");
      await page.locator("textarea").fill("示例\n退回");
      await page.getByText(/请勿换行/).waitFor();
      assert.ok(
        await page.getByRole("button", { name: "退回修改" }).isDisabled(),
      );
      await page.locator("textarea").fill("示例退回");
      await click("退回修改");
      await page.locator(".pagebar .pill.draft").waitFor();
      await page.locator("button.switch").click();
      await click("提交复核");
      await click("确认提交");
      await page.locator(".pagebar .pill.submitted").waitFor();
      await page.locator("button.switch").click();
      await page.locator('button.switch[title="切换为制单人"]').waitFor();
      if (live) {
        await click("票税核对");
        await page.getByLabel("核查批次").selectOption("RL-0604");
        await filing.getByText("模拟回执 · SIM-RL-0604-V2").waitFor();
        const stale = await ctx.newPage();
        stale.setDefaultTimeout(7500);
        async function loadEvidence() {
          await stale.goto(src);
          await stale.getByLabel("切换结算批次").selectOption("RL-0604");
          await stale.getByRole("button", { name: "06 / 05" }).click();
        }
        await loadEvidence();
        await stale.getByRole("button", { name: "票据 FP-604-A" }).waitFor();
        // Keep an old batch in memory. Even an unrelated receipt received on
        // the same day changes the snapshot, without changing eligible IDs.
        const frozen = await ctx.newPage();
        frozen.setDefaultTimeout(7500);
        frozen.on("pageerror", (e) => errors.push(e.message));
        const press = (name) =>
          frozen.getByRole("button", { name, exact: true }).first().click();
        const chooseBatch = async () => {
          await frozen.goto(src);
          await frozen.getByLabel("切换结算批次").selectOption("RL-0602");
          await press("06 / 03");
        };
        await chooseBatch();
        await press("月结报表");
        await frozen.getByRole("button", { name: "导出月报" }).waitFor();
        const other = await ctx.newPage();
        await other.goto(src);
        await other.getByRole("button", { name: "导入 CSV" }).click();
        const header = fs
          .readFileSync("samples/seed.csv", "utf8")
          .split(/\r?\n/)[0];
        await other.locator("input[type=file]").setInputFiles({
          name: "replacement.csv",
          mimeType: "text/csv",
          buffer: Buffer.from(
            header +
              "\ninvoice,RL-0604,FP-604-B,2026-06-05,,,,,,,40000,2264,active,FP-604-A\n" +
              "receipt,RL-0602,BK-0603-09,2026-06-03,M-017,B,,,,,1000,,,\n",
          ),
        });
        const imported = other.waitForResponse((res) =>
          res.url().endsWith("/api/import"),
        );
        await other.getByRole("button", { name: "校验并导入" }).click();
        assert.equal((await imported).status(), 200);
        await other.close();
        // The stale filing, worksheet and month opened in separate tabs
        // must not write even a single file from the old snapshot.
        let downloads = 0;
        const countExport = () => {
          downloads++;
        };
        for (const tab of [page, frozen]) tab.on("download", countExport);
        await click("下载模拟回执");
        await filing.getByText(/已停止导出/).waitFor();
        await click("带入差额");
        await page.getByLabel("核查说明").fill("换票前合成核查");
        await click("导出待复核底稿");
        await page
          .locator(".tax-review")
          .getByText(/已停止导出/)
          .waitFor();
        await click("导出明细");
        await page
          .getByText(/已停止导出/)
          .nth(2)
          .waitFor();
        await press("导出月报");
        await frozen.getByText(/已停止导出/).waitFor();
        await press("生成月结简报");
        await press("下载简报");
        await frozen
          .locator("dialog")
          .getByText(/已停止导出/)
          .waitFor();
        await press("关闭");
        for (const tab of [page, frozen]) tab.off("download", countExport);
        assert.equal(downloads, 0);
        console.log(
          "Stale exports blocked: receipt, tax worksheet, tax list, monthly report and brief",
        );
        await press("对账工作台");
        await frozen.getByLabel("切换结算批次").selectOption("RL-0602");
        await frozen
          .locator(".copilot")
          .getByText(/批次单据或送审版本已变更/)
          .waitFor();
        await chooseBatch();
        await press("生成处理方案");
        await press("采纳建议");
        await frozen
          .locator(".copilot")
          .getByText(/草稿已生成/)
          .first()
          .waitFor();
        await frozen.locator(".pagebar .pill.draft").waitFor();
        assert.ok(
          await frozen
            .getByRole("button", { name: "提交复核", exact: true })
            .isEnabled(),
        );
        await frozen.close();
        const staleAsk = stale.waitForResponse((r) => r.url().endsWith("/ask"));
        const askInvoice = stale.getByRole("button", {
          name: "发票税额和申报一致吗？",
        });
        await askInvoice.click();
        assert.equal((await staleAsk).status(), 409);
        await stale.getByText(/批次单据已变更/).waitFor();
        assert.equal(await stale.locator(".response").count(), 0);
        await loadEvidence();
        await askInvoice.click();
        await stale.locator(".evidence-chips").getByText("FP-604-B").click();
        await stale
          .locator("dialog")
          .getByText("FP-604-B", { exact: true })
          .first()
          .waitFor();
        await stale.close();
        await click("刷新版本");
        await filing.getByText("票据已变更，旧版仅供查阅").waitFor();
        assert.equal(
          await filing.getByRole("button", { name: "下载模拟回执" }).count(),
          0,
        );
      }
      if (live) await require("./ui_concurrency.cjs")(ctx, src, errors);
      await page.reload();
      if (live) {
        await page.locator('button.switch[title="切换为制单人"]').waitFor();
      } else {
        await page.locator('button.switch[title="切换为复核人"]').waitFor();
        await click("月结报表");
        await closing.getByText("¥5,000.00").waitFor();
        await page.getByRole("button", { name: "补收样例" }).waitFor();
      }
      assert.deepEqual(errors, []);
      console.log(live ? "Local E2E passed" : "Offline E2E passed");
      await ctx.close();
    }
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      if (running()) {
        const exited = once(app, "exit");
        app.kill("SIGTERM");
        const timer = setTimeout(() => app.kill("SIGKILL"), 6000).unref();
        await exited;
        clearTimeout(timer);
      }
    }
  }
}
run()
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
