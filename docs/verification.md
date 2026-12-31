# v0.2 验收记录

所有数值来自本机合成账套。结果只适用于当前样例和执行环境。

| 检查 | 本次结果 | 可复现入口 |
| --- | --- | --- |
| Python 服务与数据库 | 49 项全部通过，包含真实 PostgreSQL 16.2 临时实例 | `python -m unittest discover -v`，需 RL_TEST_PG_DSN，否则跳过 1 项 |
| React 前端 | 类型检查、5 项回归、两个构建全部通过 | `pnpm --dir web build` 和 `pnpm --dir web offline` |
| Chrome | 本机版与离线版均通过调查、试算、复核、凭证导出、冲正、导入和退回。检查了桌面与 390 像素宽布局 | `node scripts/ui_smoke.cjs --fixture` |
| 网关两端记录 | 一次差额调查，两端的追踪号和调用数逐一一致。第一轮查询账单和回单，第二轮整理结论 | `python scripts/check_pair.py` |
| 规则及合成网关对照 | 各 15/15，联调 30 次 HTTP 请求，本版一次测试的调查 P95 为 10.63 ms | `python scripts/eval_agent.py --fixture` |
| 账套列表基线 | 4 并发、120 次读取、4 个批次，初始样例一次抽测 P95 25.81 ms，服务错误 0，回单查询命中 ix_receipts 索引 | `python scripts/bench.py` |
| 稳定性 | 同一送审版本四次并发，1 次过账、3 次返回重复。第二张凭证写入失败时整批回滚。在线备份在独立库恢复后重试不增凭证 | [账务测试](../lab/test_ledger.py) 和 [恢复测试](../tests/test_backup.py) |

## 如何解读

合成上游按预设逻辑选择工具。评测比对数值、引用集合和执行路径，不代表真实模型表现。规则与合成模式不产生模型费用。真实上游的语义准确度、耗时、成本和失败分布仍需在明确配置后单独测试。应用层计时使用本机 ASGI 客户端，不含实际公网和并发用户负载。

本机未安装 Docker，未执行容器构建和托管 CI。开发与验收使用 Python、Node.js、本机 SQLite 与按需启动的独立 PostgreSQL。浏览器无需外部网络。系统只提供模拟申报差异核对，不连接真实税务、银行或支付服务。
