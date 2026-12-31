# 可选的 PostgreSQL 报表库

制单、复核、冲正和审计始终提交到 SQLite。报表任务按需复制结算快照，与在线请求独立运行。任务失败后可以重跑，期间报表仍显示上一次成功写入的结果。

## 运行

先启动应用，确认已生成本机合成账套。在应用使用的 Python 环境中安装可选依赖。

```sh
python -m pip install -r requirements-postgres.txt
export RL_BOOK_ID=demo
export RL_DB=data/demo.sqlite3
python -m scripts.project_book
```

运行前通过本机环境或密钥管理工具设置 `RL_PG_DSN`。使用独立的测试数据库，连接用户需要在 `public` 内创建并维护两张表、两个视图。请勿把带口令的连接串写入脚本、命令历史或仓库。报表查询用户只需视图的读取权限。

- `RL_BOOK_ID` 必填。每个源账套独占一个编号，英文字母开头，可含数字、下划线、短横线，最多 40 个字符。源数据库重建后换新编号。
- `RL_DB` 指向已有的 SQLite 文件。缺省沿用应用选库逻辑。源库按只读方式打开，使用 WAL 时须能读取对应的共享内存和 WAL 文件。
- 命令会显示结果、源审计序号和批次数。首次运行返回 `applied`，重复快照返回 `unchanged`，旧快照返回 `stale`。配置错误、来源冲突或数据库失败返回非零退出码。

## 查询与口径

```sql
SELECT book_id, last_seq, refreshed_at
FROM public.rl_books WHERE book_id = 'demo';

SELECT batch_date, status, batch_count, expected, received, pending
FROM public.rl_reconciliation WHERE book_id = 'demo'
ORDER BY batch_date, status;

SELECT batch_date, status, invoice_tax, declared_tax, tax_diff, discrepancies
FROM public.rl_tax_summary WHERE book_id = 'demo'
ORDER BY batch_date, status;
```

金额单位均为分，按批次起始日期和当前流程状态分组。应收等于交易净额减手续费，未清金额等于应收减匹配回单合计。冲正只影响会计分录，原始回单依然存在。查询已入账批次时应增加 `status = 'posted'`。这里统计当前单据匹配结果，不能据此倒推历史时点余额。

票税差异取有效状态发票的税额减合成申报税额，`discrepancies` 统计有差异的批次数。未取得有效状态发票时取零。该演示只用于筛选需复查的样本，不提交纳税申报。初始四个批次合计有 500000 分未清和 214 分税额差异，导入 `samples/topup.csv` 并重新同步后，未清归零，税差仍保留。

## 一致性与边界

1. 源端在同一 SQLite 读事务内读取审计序号和全部批次。仅传输批次编号、起始日、状态和汇总金额。商户、回单、票号、操作人、审批意见及问答文本均不写入报表表。
2. 目标端在一个 PostgreSQL 事务内校验账套来源和检查点，按账套整体替换至多 60 个批次。首次建表及刷新使用事务级 advisory lock 串行化。小型演示以此简化并发部署，批量任务较多时需独立迁移并改为分账套并发。
3. 审计序号只增不减。同序号但汇总摘要不同会报错，旧序号不会覆盖新序号。来源标记取首条审计记录的批次和时间摘要，仅用于发现误连。同步依赖所有业务变动都经账务服务写入审计，禁止直接改表。
4. 这是一条单向、手动触发的最终一致报表链路。没有跨库写事务、双向同步或实时订阅。若目标库发生手工改动，应在独立新账套编号下验证并重建快照。

## 测试

```sh
python -m unittest -v tests.test_projection
```

默认使用临时 SQLite 验证并发读一致性、字段白名单和源文件缺失。仅在显式提供 `RL_TEST_PG_DSN` 时，额外执行真实 PostgreSQL 的重复同步、旧检查点、故障回滚与汇总测试。请使用一次性空测试库。测试创建随机账套并在结束后清理对应数据，保留表与视图。
