# 出行结算实验室 · Agent Settlement Lab

[打开工作台](https://jiaru123456.github.io/agent-settlement-lab/) · [月结报表](https://jiaru123456.github.io/agent-settlement-lab/#period) · [票税核对](https://jiaru123456.github.io/agent-settlement-lab/#tax) · [Agent 评测](https://jiaru123456.github.io/agent-settlement-lab/#evaluation) · [配套网关](https://github.com/jiaru123456/agent-stream-gateway) · [v0.5.1 验收记录](docs/verification.md)

**两张银行回单都是 1,260 元，引用错了商户，调查结论还能通过吗？** 在这里，金额正确只满足一项要求。系统还会检查回单归属、证据截止日和工具调用，账务变更另需制单与复核。

这是一个使用合成账单的全栈项目。React 和 TypeScript 实现交互，FastAPI 提供鉴权、调查和结算接口，SQLite 保存本机账套，可按需向 PostgreSQL 同步报表数据。公开演示使用浏览器内的合成快照，不连接真实模型、银行或税务系统。

## 先体验一次人机协同

在[离线工作台](docs/index.html)选择 **RL-0531**。初始账套可按以下顺序操作，完整步骤和预期结果见[两分钟演示](docs/copilot.md)。

1. 在 05 / 31 点击“这笔差额怎么来的？”，再点“第二天到账了吗？”。确认跨日后，观察未清金额从 1,260 元变为零。
2. 点“生成处理方案”。建议会暂停，等制单人核对商户与更正票。先拒绝一次并说明回单归属问题，再次生成后修改核查重点，提醒复核人检查更正票。也可以直接采纳。
3. 生成草稿后人工提交，再切换到复核人，检查说明并确认入账。在“凭证与审计”查看两张凭证，在“Agent 评测 → 人工反馈”核对合成样例并运行回归。

![制单人核对回单归属并决定是否采纳](docs/copilot.png)

## 其他体验路径

1. **核对跨月收款**　进入[月结报表](https://jiaru123456.github.io/agent-settlement-lab/#period)，切到 5 月查看未清 1,260 元。回到 6 月，选择“上期结转”，点批次核验实际回单。再回月报用“补收样例”给 RL-0604 补录 5,000 元，6 月未清归零，5 月期末保持不变。支持按渠道生成简报和导出当期明细。
2. **准备人工复核**　即使回款已经结清，RL-0604 仍有 2.14 元票税差异。在该批次的对账页点“查看核对表”，票税页会选中 RL-0604。点“带入差额”，填写核查说明，导出含票号、原值、模拟调整和剩余差异的底稿。在[模拟申报与回执](docs/filings.md)中另按有效票全额更正。由复核人退回第一版，制单人核实后新建第二版，复核通过即可下载模拟回执。原账和月报保持不变。
3. **验证调查质量**　进入“Agent 评测”，运行 8 道样例。点“模拟引用错单”，观察同金额的错单如何使证据项失败，再还原结果。只有原始结果可导出。展开“问法对比”，逐项查看 20 道合成问题的旧、新规则结果。[查看评测口径](docs/evaluation.md)

![月结报表与回款渠道](docs/month.png)

<details>
<summary>展开查看对账工作台和本机网关联调评测</summary>

![出行结算实验室本机工作台](docs/workbench.png)

![合成网关的事实、引用和执行路径对照](docs/evaluation.png)

</details>

## 运行方式与样例

- **离线版**　下载并用浏览器打开 [独立演示文件](docs/index.html)。单文件只播放合成快照，支持操作演练和两份指定 CSV。刷新后恢复初始账套和制单人角色。审计轨迹中的样例导入时间为模拟值，不能用离线版验证数据库和网关。
- **本机版**　运行 Python 服务，打开 [工作台](http://127.0.0.1:8765/)。审批、记账、导入和审计使用真实的本地 SQLite 文件，无需云服务器。默认使用本地规则。
- **网关联调版**　连接 Agent Stream Gateway 的本机调用接口。合成上游可离线验证多轮工具调用和追踪。模型仅能在本机指定的主题内安排取证。真实模型需单独配置，详见[只读调查与评测](docs/agent.md)。

| 批次 | 可验证的场景 |
| --- | --- |
| RL-0531 | 5 月 31 日订单净额比到账多 1,900 元。点“这笔差额怎么来的？”，核对 640 元手续费和 1,260 元未清。切到 6 月 1 日看未清余额归零、同额异商户回单被排除、更正票替换原票。 |
| RL-0602 | 同月三笔回单，其中两笔同日。切至最后一天，原票与更正票同额，只有更正票能提交。按回单生成三张凭证。 |
| RL-0603 | 零手续费，不需要手续费发票，记账时省略金额为零的分录。 |
| RL-0604 | 当前待收 5,000 元。导入补收样例后，到账结清。票税核对仍显示 2.14 元差异，需单独核查。 |

在最新日期检查已匹配的单据，提交复核。演示模式点击右上角切换为复核人，确认后查看借贷分录和审计记录。退回需要说明原因，重新提交后旧复核页面失效。已入账批次可由复核人冲正，系统保留原凭证并追加方向相反的分录。冲正后此批次结束。**费率规则**支持修改基点做只读试算，不改变已保存的金额。

## 从源码启动

建议使用 Python 3.12、Node.js 24.12 以上的 24.x 和 pnpm 11。以下命令在本项目根目录执行。若使用含 `web/dist` 的本机发行包，可跳过前端安装和构建。

```sh
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
pnpm --dir web install --frozen-lockfile --ignore-scripts
pnpm --dir web build
python server.py
```

**连通两个作品**　先停止单独启动的后端。将已信任的 Agent Stream Gateway v0.2.1-alpha.4 源码放在同级目录，按其说明安装依赖并构建。启动器接收网关目录，调用原版服务并注入仅本机运行的合成上游。此模式禁用控制台的通用模型探测，请从工作台发起调查。

```sh
python scripts/start_pair.py ../agent-stream-gateway
```

打开 [工作台](http://127.0.0.1:8765/) 发起一次调查。展开“调用明细”，用追踪号在[本机网关控制台](http://127.0.0.1:8798/)核对。合成模式的演示管理口令见[联调说明](docs/agent.md)。真实上游使用独立凭据。Ctrl+C 停止两个服务。

**验证真实分权**　默认免口令演示允许同一访客切换角色。要使用独立口令，在启动前通过本机环境设置 `RL_AUTH=required`、`RL_PREPARER_PASSWORD` 和 `RL_REVIEWER_PASSWORD`。两枚口令须不同且各至少 12 个字符。使用两个浏览器会话登录，角色分别为 preparer 和 reviewer。仅服务端签发身份，表单不能提交角色和分录。内存会话 1 小时失效，重启后重新登录。免口令模式默认使用 `data/demo.sqlite3`，口令模式使用 `data/ledger.sqlite3`。可用 `RL_DB` 指定路径，两种模式禁止复用同一文件。不要把免口令演示暴露到公网。

## 架构

```mermaid
flowchart LR
  UI[React 19 · TypeScript · Vite] --> API[FastAPI / 会话 / 请求追踪]
  API --> Engine[制单、复核与记账]
  API --> Task[处理建议与人工确认]
  Task --> DB
  Task -->|人工提交时核对| Engine
  Engine --> DB[(SQLite WAL)]
  API --> Month[按单据日期归集月报]
  Month --> DB
  API --> Agent[只读调查]
  Agent -->|工具规划| GW[Agent Stream Gateway]
  GW --> Sim[合成上游]
  GW -.显式启用.-> LLM[New API 兼容模型]
  Agent --> Snapshot[限定批次和日期的证据快照]
  DB -->|按需单向同步| PG[(PostgreSQL 报表)]
```

- [账务引擎](lab/ledger.py) 用整数分和基点计算金额。复核时重新校验证据、费率和账期。审批、凭证、分录、审计同事务提交。
- [服务端](server.py) 路由按身份授权，限制 JSON 大小与字段，拒绝重复字段、跨站来源和非本机 Host。演示账套为单账套，两个角色均可查看账套内各批次。
- [调查助手](agent.py) 仅能调用查账、查回单、查票和整理结果四类工具。金额与证据由服务端生成。模型输出不进入记账事务。
- [协同任务](docs/copilot.md) 将调查、决定和送审版本关联。确认时重验单据，修改或拒绝由复核人确认后可用于合成题回归。
- [月报服务](docs/period.md) 使用一份账套快照按月结转未清，按回单日归集到账。页面验证明细和单据是否一致，若发生并发导入造成两次查询结果不一致，会提示刷新。
- [数据导入及验收](docs/engineering.md) · [报表同步](docs/projection.md) · [故障排查与部署](docs/operations.md) · [前端依赖声明](THIRD-PARTY-NOTICES.txt)

## 数据与使用范围

仓库只包含自建合成账单。请勿上传真实回单、口令和未脱敏资料。仅在本机或受控开发环境使用。公开演示在浏览器内运行，不调用模型或真实财务服务。部分代码、测试和文档使用 AI 辅助完成。原创内容未附加开源许可，第三方组件按各自许可使用。详见[版权与使用声明](COPYRIGHT.md)和[第三方许可](THIRD-PARTY-NOTICES.txt)。

调查问题在本机归类。启用网关时只传预设主题、工具说明、状态枚举及必要的协议字段。导出的调查记录不含原始问题，票税试算底稿包含手填说明。建议的修改和拒绝说明保留在当前账套内，两个角色都可查看。人工反馈只按分类选择预设合成题。报告文件名和内容均标明模拟用途，导入模板仅在文件名标注，保留原 CSV 格式。离线监控显示模拟操作和回放次数，未采集的服务指标不以零代替。

## 验证与重新构建

[查看本机验收记录与适用范围](docs/verification.md)

```sh
python -m pip install -r requirements-test.txt
python -m unittest discover -v
python scripts/eval_agent.py
python scripts/eval_intents.py
python scripts/bench.py
python scripts/snapshots.py
python scripts/notices.py
pnpm --dir web build
pnpm --dir web offline
cp web/preview/index.html docs/index.html
```

`python -m lab.demo` 仅使用标准库，可单独查看账务流程。准备好两份前端、配套网关依赖和浏览器后，执行 `python scripts/verify_pair.py ../agent-stream-gateway`，在临时账套中核对追踪号、两组评测及浏览器操作。操作说明见[运行手册](docs/operations.md)。所有样例和测试均为合成数据，勿导入真实回单、个人信息或单位资料。
