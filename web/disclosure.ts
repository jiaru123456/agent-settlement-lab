import { csvText } from "./reconciliation.ts";
import type { Answer } from "./types.ts";

export const demoNotice = "模拟数据，非正式财务凭证";
export const privacyWarning =
  "检测到疑似敏感信息，请移除后重试。请只使用合成数据。";

// Browser-side warning for accidental paste. The service enforces its own
// outbound contract independently, even if the client bypasses this check.
export function sensitiveInput(raw: string) {
  const text = raw
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(
      /(?<![a-z0-9])(?:20\d{2}-\d{2}-\d{2}|(?:BK|RL)-\d{4}(?:-\d{2})?)(?![a-z0-9-])/giu,
      "#",
    );
  return (
    /@|(?:\p{Nd}[\s().+\-]*){10}|身份证|护照|银行卡|手机号|电话|座机|密钥|密码|口令|私钥|令牌/u.test(
      text,
    ) ||
    /(?:^|[^a-z0-9])[egpsd][a-z0-9]\d{7}(?![a-z0-9])/iu.test(text) ||
    /api[\s_-]*key|authorization|bearer|password|secret|token/iu.test(text) ||
    /(?<![a-z0-9])sk[-_][a-z0-9]|gh[pousr]_|github[_-]pat[_-]|AKIA[A-Z0-9]|BEGIN [A-Z ]*PRIVATE KEY/iu.test(
      text,
    )
  );
}

// Count Unicode code points like the API. Only ASCII spaces are printable
// separators, so hidden characters and pasted line breaks cannot enter audit.
export function reasonError(raw: string) {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    [...raw].length > 160 ||
    /[\p{C}\p{Z}]/u.test(raw.replaceAll(" ", ""))
  ) {
    return "处理原因须为 1 至 160 个可见字符，请勿换行";
  }
  return sensitiveInput(raw) ? privacyWarning : "";
}

// Preserve existing column order and formula neutralisation. Leave the two
// machine-readable import templates byte-compatible with the CSV parser.
export function markedCsv(rows: (string | number | null)[][]) {
  return csvText(
    rows.map((row, index) =>
      row.length
        ? [...row, index === 0 ? "用途声明（" + demoNotice + "）" : demoNotice]
        : [],
    ),
  );
}
export const reportName = (name: string) => "模拟数据-" + name;
export const markedText = (body: string) => demoNotice + "\r\n\r\n" + body;

// Never include the user's free-text question in downloadable reports.
export function investigationTopic(tools: Answer["tools"]) {
  if (!tools.length) return "只读范围说明";
  if (tools.includes("list_receipts") && tools.includes("check_invoice"))
    return "综合对账";
  if (tools.includes("list_receipts")) return "到账差异";
  if (tools.includes("check_invoice")) return "票税核对";
  return "计费核对";
}
