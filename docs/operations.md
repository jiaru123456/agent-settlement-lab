# 部署、回归和恢复

## 本机与容器

从发行包运行时，先按 README 建立 Python 环境。开发时还可启动 `pnpm --dir web dev`，Vite 将相对路径 /api 转到本机 8765。离线快照从种子数据生成，无需读取本机账套。网关的静态展示站不提供远程推理接口。联调建议在宿主机运行两个作品。

Docker 路径以独立口令模式运行。先设置 README 中两枚不同的口令，执行以下命令。Compose 将工作台端口仅映射到宿主机回环地址，使用命名卷持久化。容器默认使用规则分析，不从容器回环端口访问宿主机的网关。

```sh
docker compose up --build -d app
curl --fail http://127.0.0.1:8765/healthz
docker compose logs --tail 50 app
```

可选报表链路再设置独立的 `RL_REPORT_PASSWORD`，仅用新建测试库。执行 `docker compose --profile reporting run --build --rm sync` 手动同步一次。执行 `docker compose --profile reporting down` 关闭服务并保留卷。详见[报表口径](projection.md)。

## 日常定位与恢复演练

- **调查降级**　查看运行监控中的模式、耗时、调查 ID 和网关追踪号。先确认 8797 的合成上游进程正常，再从 8798 控制台查看状态。关闭网关单独运行工作台时，调查应回退到规则分析且产生告警。审批不依赖网关。
- **服务告警**　接口记录请求号、路由模板、响应状态和耗时。超过 1,500 毫秒、服务端错误和助手降级会进入最近 8 条进程告警。指标只在当前进程累计，P95 使用最近 250 次 API 请求。面板手工刷新。没有外部通知或值班系统。
- **账务错误**　先刷新批次，核实回单 ID、凭证数、版本与审批状态。响应丢失后用相同版本重放。出现旧版本冲突则重新核对单据，不能盲目换成新版本。锁期时交人工复核。
- **备份与恢复**　运行 `python scripts/backup.py data/demo.sqlite3 data/checkpoint.sqlite3`。在线备份检查完整性、外键和凭证平衡，要求目标文件不存在。演练恢复时使用独立端口和复制出的账库，不覆盖源库。

```sh
python scripts/backup.py data/checkpoint.sqlite3 data/recovered.sqlite3
RL_DB=data/recovered.sqlite3 RL_PORT=8766 python server.py
```

正式变更前备份数据库并保留旧版发布包。失败时先停止写入，使用通过检查的独立副本和对应版本启动，核对最后审批、借贷总额及未清后再决定是否切换。重启会使原会话失效。实际备份策略还需考虑保留期限、权限和恢复点目标。

## 复现验证

两个项目均安装依赖并完成构建后，在结算项目根目录执行下列命令。网关目录应来自已核实的源码。验证脚本只启动本机临时账套与合成上游，检查端到端追踪、两套评测和浏览器流程，退出时关闭进程。macOS 和 Linux 支持进程组清理。浏览器依赖见下方示例。

```sh
NODE_PATH="$PWD/.tools/node_modules" python scripts/verify_pair.py ../agent-stream-gateway
```


- `python -m unittest discover -v` 运行账务、HTTP、调查、恢复和报表测试。PostgreSQL 测试要求提供独立的 RL_TEST_PG_DSN。
- `python scripts/bench.py --clients 4 --count 120` 使用临时 SQLite 和 ASGI TestClient，预热 5 次后读取四个完整批次，输出 P50、P95、错误、吞吐和回单查询计划。这是本机应用层基线，不含外网、浏览器、模型和公网排队时间。
- `python scripts/eval_agent.py --fixture` 需要已启动的联调网关。题目按关键事实、证据集合和执行路径打分，回退不算联调成功。真实模型另行评测。
- `node scripts/ui_smoke.cjs` 需要 Node、Playwright、Chromium 及已构建的两份页面。脚本启动临时账套，验证桌面、移动端宽度、费率试算、调查、复核、凭证下载、冲正、CSV 和退回。已启动合成网关时可追加 `--fixture` 断言追踪号。可通过 CHROME_BIN 指定本地 Chrome 可执行文件，通过 PYTHON 指定解释器。依赖可安装在独立测试目录。

```sh
npm install --prefix .tools --ignore-scripts playwright@1.62.1
.tools/node_modules/.bin/playwright install chromium
NODE_PATH="$PWD/.tools/node_modules" node scripts/ui_smoke.cjs
```

[持续集成配置](../.github/workflows/check.yml)运行回归、检查快照一致性、构建本机与离线页面、验证容器启动并保存单文件页面。向 main、dev_* 推送，向 main 发起拉取请求或手动触发时运行。联调固定配套网关提交，运行网关测试、合成上游与浏览器回归。仅申请仓库内容读取权限，工作流不部署服务。公开前仅分发静态预览或经检查的源码包，不上传账库、日志、环境文件或真实单据。
