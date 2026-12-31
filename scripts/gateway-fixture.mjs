// In-process synthetic upstream. Only the two loopback listeners below use sockets.
// The gateway's own HTTP auth, protocol validator, model routing and trace store run unmodified.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const parent = fileURLToPath(new URL("../../", import.meta.url));
const root =
  process.argv[2] ||
  ["agent-stream-gateway", "GitHub/agent-stream-gateway"]
    .map((name) => resolve(parent, name))
    .find((path) => existsSync(resolve(path, "src/server.ts")));
if (!root) throw Error("请追加已安装依赖的 Agent Stream Gateway 源码根目录");
const load = (name) => import(pathToFileURL(resolve(root, "src", name)).href);
const { readConfig } = await load("config.ts");
const { createGateway } = await load("server.ts");
const cfg = readConfig({
  SB_MODE: "new-api",
  SB_PORT: process.env.RL_GATEWAY_PORT || "8797",
  SB_ADMIN_PORT: process.env.RL_GATEWAY_ADMIN_PORT || "8798",
  SB_RPM: "600",
  SB_GATEWAY_KEY: "local-fixture-agent-settlement-lab-only",
  SB_ADMIN_KEY: "local-fixture-inspection-only",
  SB_MODEL_ALIAS: "agent-settlement-lab-fixture",
  NEW_API_ORIGIN: "https://synthetic.invalid",
  NEW_API_MODEL: "finance-fixture",
  NEW_API_KEY: "local-fixture-unused",
});

function focus(question) {
  if (/报告|报表|汇总|概览|全部信息|全部情况|总结/.test(question)) return "report";
  if (/发票|税|票据|票款|换票/.test(question)) return "invoice";
  if (/到账|待收|未收|差|对账|清算|回单|结算|未清|余额|跨月/.test(question))
    return "balance";
  if (/手续费|费率|计费|扣费|服务费/.test(question)) return "fee";
  return "report";
}

async function fixture(url, { body }) {
  if (url !== cfg.upstream.url) throw Error("拒绝其他上游");
  const { messages, model } = JSON.parse(body);
  if (
    model !== "finance-fixture" ||
    !messages[0].content?.startsWith("AgentSettlementLab/v2")
  ) {
    // Also respond safely to the gateway console's unrelated probes.
    return new Response(null, { status: 400 });
  }
  const topic = focus(messages.find((m) => m.role === "user").content);
  const results = messages
    .filter((m) => m.role === "tool")
    .map((m) => JSON.parse(m.content));
  const facts = Object.assign({}, ...results);
  const names = ["get_bill"];
  if (["balance", "report"].includes(topic)) names.push("list_receipts");
  if (["invoice", "report"].includes(topic)) names.push("check_invoice");
  const call = (name, args) => ({
    type: "function",
    id: "rl_" + name,
    function: { name, arguments: JSON.stringify(args) },
  });
  const tool_calls =
    results.length === 0
      ? names.map((name) => call(name, {}))
      : [call("compose", { focus: topic, ...facts })];
  return Response.json({
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: { role: "assistant", content: null, tool_calls },
      },
    ],
  });
}

const app = createGateway(cfg, fixture, "agent-settlement-lab");
try {
  await app.gateway.listen({ port: cfg.port, host: "127.0.0.1" });
  await app.admin.listen({ port: cfg.adminPort, host: "127.0.0.1" });
  console.log("Agent Settlement Lab · Agent Stream Gateway · 合成上游（无模型推理）");
  console.log("API http://127.0.0.1:" + cfg.port + "/v1");
  console.log("控制台 http://127.0.0.1:" + cfg.adminPort + "/");
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => app.close());
} catch (err) {
  await app.close();
  console.error(
    err.code === "EADDRINUSE"
      ? "网关或控制台端口被占用"
      : "网关启动失败 " + (err.code || "unknown"),
  );
  process.exitCode = 1;
}
