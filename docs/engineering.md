# 账务口径、接口和验收

## 业务约定

本案例从已形成渠道清算款借方余额的阶段开始。上游订单按批次汇总。同一渠道、商户及批次下，可有多笔不同日期的到账。退回订单款和渠道服务费分别核算。手续费按含税总额列支，不重复确认票据金额。本例不判断抵扣资格，不执行真实发票查验、纳税申报或法定结账。

1. 订单净额等于实付减退款。批次手续费等于净额分乘以费率基点，加 5000 后整除 10000。按批次四舍五入一次，费率快照随渠道、日期和基点保存。
2. 应到账等于净额减手续费。只有批次、渠道、商户匹配且不早于结算日的回单进入自动匹配。未清展示按业务日期截取。回单不能因金额相等而替代另一商户的证据。
3. 同一批次可有多张历史票，最多一张 active 票。替换链必须完整、无环、日期有序，每张旧票最多有一张后继票。核对金额、状态和替换关系。手续费为零时允许无票，记账跳过零分录。
4. 票税核对按当前有效状态票面税额减批次模拟申报税额计算。没有当前票时以零参与差额。是否能用于记账还要核对金额和日期。票税差单列，不能并入现金差。票税差异不自动阻止清算款入账。
5. 截止日查询是按单据日期重建的业务视图。它不记录历史导入时间，模拟申报的草稿和复核历史独立存储，详见[模拟申报](filings.md)。批次状态、凭证、税差清单均反映最新处理状态。

## 单据数据与接口

金额列为人民币分的非负整数，费率列为基点。样例采用 UTF-8，允许 BOM。首行次序见 [CSV 模板](../samples/import.csv)。类型之外的列留空，标识符须以英文字母开头，后续可用字母、数字、下划线和短横线，最长 32 位。每次最多 100 行数据、10 个批次，单账套最多 60 批。每批限 32 张回单与 8 张发票。

| 类型 | 列 | 含义 |
| --- | --- | --- |
| batch | batch, date, merchant, channel, paid, refunded, fee_bps, declared_tax | 批次及订单汇总、费率、模拟申报税额 |
| receipt | batch, id, date, merchant, channel, amount | 银行回单与到账分 |
| invoice | batch, id, date, amount, tax, status, replaces | 价税合计、票面税额、active / replaced / void、被替换票号 |

在草稿阶段，先导入 [双批次](../samples/import.csv)，再导入 [同额更正](../samples/correction.csv)。RL-0801 的 FP-801-A 自动转为已替换。新旧票合计相同，提交旧票仍被拒绝。重复导入原文件不会恢复旧票。[补收样例](../samples/topup.csv) 单独给 RL-0604 增加回单。自定义文件和追加更正请使用本机服务。

一次补录可包含多次更正。例如已有原票 A，先由 B 更正 A，再由 C 更正 B。可在同一文件中按任意行序提交 B（`replaced`，引用 A）和 C（`active`，引用 B），只有 C 可用于送审。若分两次补录，第一次将 B 标为 `active`，第二次补入 C 时系统自动更新 B。每次导入都必须构成完整的更正链。断链、分叉、日期倒置或其他行校验失败时整份回滚，原有效票保持不变。

API 使用 JSON 和 Bearer 会话。机器可读请求结构由本机 `/openapi.json` 提供。未登录返回 401，无权限返回 403，业务冲突返回 409，字段错误返回 422。每个响应有 X-Request-ID。

送审、复核、退回和冲正都须携带读取批次时的整数 `revision`。首次草稿版本为 0，送审成功后变为 1。此时立即重试相同的版本 0 请求只记录 `duplicate`。复核人退回后，草稿保留版本 1，重放旧请求返回 409。制单人须刷新核对后用版本 1 重新提交，送审版本变为 2。此时版本 1 的旧复核请求也会被拒绝。

| 方法和路径 | 身份 | 结果 |
| --- | --- | --- |
| GET /api/config · POST /api/login | 公开 | 演示与助手类型、换取会话 |
| GET /api/batches | 已登录 | 账套内所有批次及单据、凭证，每批最近 100 条审计 |
| GET /api/batches/{id}/snapshot | 已登录 | 读取单批次及凭证，下载前复核单据版本、送审版本和状态 |
| GET /api/periods | 已登录 | [收款月报](period.md)，按单据日期汇总期初、应收、到账与期末，返回各批次回单号 |
| POST /api/import | 制单人 | 校验 CSV，整份提交或整份回滚 |
| POST /api/batches/{id}/submit | 制单人 | 提交草稿版本 `revision`、回单列表 `receipt_ids` 和票号 `invoice_id`，工作台附带 `observed`。已确认的建议须绑定 `task_id`，服务端冻结证据 |
| POST /api/batches/{id}/review | 复核人 | 重算并核对冻结证据、期间、修订号，生成凭证 |
| POST /api/batches/{id}/reject · reverse | 复核人 | 退回重制或原期间反向冲正，均需原因 |
| POST /api/batches/{id}/ask | 已登录 | 按截止日回答，返回调查号、证据 ID、工具、耗时和追踪号 |
| GET /api/batches/{id}/copilot | 已登录 | 同一快照中的建议、审计、批次状态、送审版本与单据版本 |
| POST /api/batches/{id}/copilot | 制单人 | `propose` 携带 `investigation_id` 和草稿 `revision`，省略版本仅适用于初稿 0。决定携带 `task_id`、`version` 和 `action`。采纳为 `accept`，修改 `modify` 或拒绝 `reject` 还需 `category` 和 `reason`。详见[协同状态](copilot.md)。 |
| GET /api/copilot · /api/feedback | 已登录 | 账套内的建议历史与已确认的回归关联 |
| POST /api/feedback | 复核人 | 仅提交 `task_id`，服务端核对决定并读取类别，重复确认不重复建档 |
| GET /api/feedback-snapshot | 已登录 | 在同一读事务中返回决定历史 `history` 和回归关联 `cases` |
| POST /api/feedback-snapshot | 复核人 | 按 `task_id` 确认反馈，在同一写事务中返回更新后的两组记录 |
| GET /api/metrics · /api/investigations | 已登录 | 进程统计、最近 50 条持久化调查摘要 |
| POST /api/logout | 已登录 | 立即注销会话 |

### 送审与导出时的版本校验

制单页打开提交表单时保留 `observed`，其中包含 `evidence_version`、最新建议的 `task_id` 和 `task_version`。若从未生成过建议，后两个字段均为 `null`。服务端在写事务中比较单据与建议版本。其他窗口修改决定或补录后，旧表单提交会收到 HTTP 409，制单人需要刷新后重新核对。已采纳或修改的建议须用顶层 `task_id` 关联，复核人才能看到对应说明。

为兼容旧客户端，没有有效建议时仍接受省略 `observed` 的手工送审。服务端会核验所选单据和送审版本，但无法判断旧窗口是否看过所有补录单据。存在待确认、已采纳或已修改的有效建议时，旧客户端不能直接手工覆盖。当前工作台始终携带 `observed`。

[导出校验](../web/useCheckedExport.ts)在点击下载时重新读取快照。单批次文件核对对应批次，月报、简报和票税明细核对整个账套，新增批次也会触发刷新提示。后者采取保守策略，即使变化发生在当前筛选范围外也会停止导出。校验仅针对读取快照的时点，之后的账务变更请重新导出。

## 账务回归

| 故障 | 修复与机制 | 直接证据 |
| --- | --- | --- |
| 同月第二次到账触发唯一键 | 按回单编号和冲正标志防重，账期仅用于锁期判断。分录挂凭证号。 | test_same_month_n_receipts_book_by_source_event |
| 零费率违反借贷约束 | 免手续费和舍入至零均省略费用行，分录仍须单边为正。 | test_zero_rate_no_invoice_or_zero_entry、test_rounds_to_zero_with_optional_zero_invoice |
| 同额原票仍可入账 | 同批替换链、单有效票约束和状态校验。支持分次补导，不以金额判断有效性。 | test_same_amount_replaced_invoice_must_fail、test_incremental_same_amount_correction_and_replay |
| 多次更正受补录行序影响 | 合并新旧票后校验整条关系，出错保留原票状态。 | test_multilevel_invoice_chain_matches_full_and_separate_imports、test_invalid_supplement_restores_original_active_invoice |
| 旧送审请求重放后覆盖退回结果 | 写事务中核对草稿版本，区分重复提交和主动重提。 | test_late_submit_retry_cannot_reopen_returned_draft、[送审接口测试](../tests/test_server.py) |

[账务回归测试](../lab/test_ledger.py)同时注入第二张凭证写入失败、锁期、同额不同商户和并发重放。每张凭证先验证借贷平衡，失败时撤销整个审批事务。业务拒绝单独留审计。成功审批一次后，重试原请求只记录重复操作。原期间锁定时禁止冲正，跨闭账期调整须另行设计。库内触发器限制修改和删除审计行，拥有主机和数据库管理员权限者仍属信任边界。

## 团队开发与验收

需求变更先提供合成的正例、反例和账期边界，确认计费基数、税差是否阻塞及冲正日期。修改底层规则时同时更新账务测试与浏览器截止日测试，运行快照脚本，审阅差异。前端不自建记账接口。新增模型工具只读、无任意参数，先定义允许的事实枚举和证据集合，再补全缺证、越权、超时和串批测试。AI 辅助生成的代码也走同一验收流程。

目前使用模块化单体和单写库，读侧可同步到 PostgreSQL。服务只提供一个受信任账套，制单与复核是两个固定账号。需要多组织、多用户、高并发和多节点时，先补统一身份、账套隔离、共享会话和并发压测。个人演示不替代真实团队协作、生产运维和线上业务效果的证明。
