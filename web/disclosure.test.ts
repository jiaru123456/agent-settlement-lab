import { test } from "node:test";
import assert from "node:assert/strict";
import {
  demoNotice,
  investigationTopic,
  markedCsv,
  markedText,
  reportName,
  sensitiveInput,
} from "./disclosure.ts";

test("reports mark each data line without moving amount fields or disabling CSV safety", () => {
  const rows = [["批次", "金额"], ["=demo", -12], [], ["A", 0]];
  const text = markedCsv(rows);
  assert.deepEqual(text.split("\r\n"), [
    '"批次","金额","用途声明（模拟数据，非正式财务凭证）"',
    `"'=demo",-12,"${demoNotice}"`,
    "",
    `"A",0,"${demoNotice}"`,
  ]);
  assert.equal(rows[0].length, 2);
  assert.ok(markedText("简报").startsWith(demoNotice));
  assert.equal(reportName("示例.txt"), "模拟数据-示例.txt");
});
test("accidental pastes are rejected before submission including full-width and separated digits", () => {
  for (const item of [
    "demo@example.invalid",
    "１３８ ００００ ００００",
    "卡号 " + "42".repeat(8),
    "API_KEY=demo",
    "Bearer example",
    "密码：示例",
    "护照",
    "电话 12345678",
    "座机 12345678",
    "令牌 demo",
    "token sample",
    "2026-06-01 " + "0".repeat(11),
    "邮箱＠示例",
    "ＡＰＩ\u200B＿ＫＥＹ",
    "０１０ １２３４ ５６７８",
    "sk-" + "a".repeat(18),
  ])
    assert.equal(sensitiveInput(item), true);
  for (const item of [
    "RL-0531 的 1,260 元呢？",
    "2026-06-01 的票税一致吗？",
    "手续费怎么算？",
    "2026-06-01 1260元到账了吗",
    "BK-0601-02 1260元到账了吗",
    "RL-0531 126000元",
    "生成对账报告",
    "核对当前票面后试算",
  ])
    assert.equal(sensitiveInput(item), false);
});
test("investigation downloads use fixed topics derived only from approved tools", () => {
  assert.equal(investigationTopic([]), "只读范围说明");
  assert.equal(investigationTopic(["get_bill", "list_receipts"]), "到账差异");
  assert.equal(
    investigationTopic(["check_invoice", "list_receipts", "get_bill"]),
    "综合对账",
  );
});
