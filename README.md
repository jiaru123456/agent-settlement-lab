# 出行结算实验室 · Agent Settlement Lab

出行收款的结算工作台。用一笔跨月的合成账单，演示从核对回单、票税检查、只读调查，到双人复核、生成凭证、冲正和追踪故障的过程。项目不接触真实财务系统，不发起转账、抵扣或报税。

![出行结算实验室本机工作台](docs/workbench.png)

## 先体验一次

- **离线版**　下载并用浏览器打开 [独立演示文件](docs/index.html)。单文件只播放合成快照，支持操作演练和两份指定 CSV。刷新会重置，不能用它验证数据库和网关。
- **本机版**　运行 Python 服务，打开 [工作台](http://127.0.0.1:8765/)。审批、记账、导入和审计使用真实的本地 SQLite 文件，无需云服务器。默认使用本地规则。
- **网关联调版**　连接 Agent Stream Gateway 的本机调用接口。合成上游可离线验证多轮工具调用和追踪。真实模型需单独配置，详见[只读调查与评测](docs/agent.md)。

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

**连通两个作品**　先停止单独启动的后端。将已信任的 Agent Stream Gateway v0.2.1-alpha.2 源码放在同级目录，按其说明安装依赖并构建。启动器接收网关目录，调用原版服务并注入仅本机运行的合成上游。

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
  Engine --> DB[(SQLite WAL)]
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
- [数据导入及验收](docs/engineering.md) · [报表同步](docs/projection.md) · [故障排查与部署](docs/operations.md) · [前端依赖声明](THIRD-PARTY-NOTICES.txt)

## 数据与使用范围

仓库只包含自建合成账单。请勿上传真实回单、口令和未脱敏资料。仅在本机或受控开发环境使用。公开演示在浏览器内运行，不调用模型或真实财务服务。原创内容未附加开源许可，第三方组件按各自许可使用。

## 验证与重新构建

[查看本机验收记录与适用范围](docs/verification.md)

```sh
python -m pip install -r requirements-test.txt
python -m unittest discover -v
python scripts/eval_agent.py
python scripts/bench.py
python scripts/snapshots.py
python scripts/notices.py
pnpm --dir web build
pnpm --dir web offline
cp web/preview/index.html docs/index.html
```

`python -m lab.demo` 仅使用标准库，可单独查看账务流程。完整验证可另外运行 PostgreSQL 集成测试、网关评测和浏览器回归。操作说明见[运行手册](docs/operations.md)。所有样例和测试均为合成数据，勿导入真实回单、个人信息或单位资料。
