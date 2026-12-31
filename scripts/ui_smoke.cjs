/** Disposable UI regression. Uses an installed Playwright and browser, no real upstream. */
const { chromium } = require("playwright");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const { once } = require("node:events");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-settlement-lab-ui-"));
const offline = pathToFileURL(path.resolve("web/preview/index.html")).href;
const server = "http://127.0.0.1:18765/";
async function run() {
  const through = process.argv.includes("--fixture");
  const env = {
    ...process.env,
    RL_AGENT: through ? "fixture" : "rules",
    RL_BIND: "127.0.0.1",
    RL_DB: tmp + "/test.sqlite3",
    RL_PORT: "18765",
    RL_PREPARER_PASSWORD: "",
    RL_REVIEWER_PASSWORD: "",
    RL_AUTH: "",
  };
  const app = spawn(process.env.PYTHON || "python3", ["-B", "server.py"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  app.stderr.on("data", (s) => {
    if (/ERR|fail/.test(String(s))) console.log("LOG", String(s));
  });
  let browser;
  try {
    for (let i = 0; i < 80; i++) {
      if (app.exitCode != null) throw Error("temp app failed");
      if (
        await fetch(server + "healthz")
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (app.exitCode !== null) throw Error("temp app failed");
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
      await page.setViewportSize({ width: 390, height: 844 });
      if (live) await snap("mobile");
      await page.setViewportSize({ width: 1280, height: 840 });
      async function exportText(action, filename) {
        const download = page.waitForEvent("download");
        await click(action);
        const file = await download;
        assert.match(file.suggestedFilename(), filename);
        return fs.readFileSync(await file.path(), "utf8");
      }
      async function responsive(name) {
        if (live) await snap(name);
        await page.setViewportSize({ width: 390, height: 844 });
        await snap((live ? "" : "offline-") + name + "-mobile");
        await page.setViewportSize({ width: 1280, height: 840 });
      }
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
      await page
        .locator("input[type=file]")
        .setInputFiles("samples/import.csv");
      await click("校验并导入");
      await page.getByText("RL-0801", { exact: true }).first().waitFor();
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
      await page.getByLabel("核查说明").fill("核对当前票面后试算");
      const worksheet = await exportText(
        "导出待复核底稿",
        /票税待复核底稿.csv$/,
      );
      assert.match(worksheet, /214,214,2264,0,/);
      await responsive("tax-trial");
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
      await responsive("evaluation");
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
      await click("06 / 01");
      if (live) await snap("cleared");
      await click("提交复核");
      await click("确认提交");
      await page.locator(".pagebar .pill.submitted").waitFor();
      assert.equal(await page.locator(".dates .chosen").innerText(), "06 / 01");
      await page
        .locator("main")
        .getByRole("button", { name: "切换为复核人" })
        .click();
      await click("复核入账");
      await click("确认入账");
      await page
        .getByText(/记账凭证.*2/)
        .first()
        .waitFor();
      if (live) await snap("journal");
      const dl = page.waitForEvent("download");
      await click("导出凭证");
      assert.match((await dl).suggestedFilename(), /凭证.csv$/);
      await click("票税核对");
      await page.getByText("票税差异明细").waitFor();
      if (live) await snap("tax");
      await click("运行监控");
      await page.getByText("查看追踪").first().waitFor();
      if (live) await snap("ops");
      await click("对账工作台");
      await click("06 / 01");
      await click("冲正");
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
      await page.locator("textarea").fill("示例退回");
      await click("退回修改");
      await page.locator(".pagebar .pill.draft").waitFor();
      assert.deepEqual(errors, []);
      console.log(live ? "Local E2E passed" : "Offline E2E passed");
      await ctx.close();
    }
  } finally {
    if (browser) await browser.close();
    if (app.exitCode == null) {
      app.kill("SIGTERM");
      await once(app, "exit");
    }
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
