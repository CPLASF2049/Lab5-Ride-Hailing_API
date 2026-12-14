# 沪行 · Lab 5 网约车平台的微服务可观测性

高级软件工程第 32 组选择订单详情接口 `GET /api/orders/{id}`。订单查询服务从本地读模型获取订单，再向司机服务补充资料。司机资料缺失时，用户仍能看到订单和 HTTP 200，因此我们同时监控响应耗时、HTTP 状态和业务完整性。

[五部分实验报告](report-lab5.md) · [实验结果摘要](docs/evidence/lab5-fault-summary.md) · [原始指标、日志和调用链](docs/evidence/lab5-fault.json) · [课程说明](docs/assignment-lab5.md)

## 小组与版本

| 姓名 | 学号 | 分工安排 |
| --- | --- | --- |
| 李金正 | 26113050066 | 观测接入、Grafana 配置、SLO 与告警、故障实验 |
| 李思源 | 26213050248 | 业务指标、日志规范、测试与报告、部署复核 |
| 陈星岩 | 26113050014 | Lab 4 回归、跨服务追踪与 SLI 核对、容器验收、报告数据核对 |

分工沿用 Lab 4 与 Lab 5 骨架中的小组安排，提交前由小组核对。仓库为 [CPLASF2049/Lab5-Ride-Hailing_API](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API)。骨架初始提交为 [54c2c8d](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API/commit/54c2c8d)，本次基于 [11d7e03](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API/commit/11d7e03a8ecf34630a5c99df2ec429f0fa0dadbb) 完善，并合入本地 Lab 4 `e1c6bd7` 的相关修复。本次实现、测试和故障实验记录见提交 [5017b1e](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API/commit/5017b1e9c5ed191824072de1764e4359df3746af)。

## 启动与访问

使用支持 Linux 容器和 `docker compose` 的 Docker Desktop 或 Docker Engine。实验在 macOS 上验证，Docker Engine 29.2.1、Compose 5.0.2、容器内 Node.js 24.24.0。宿主机运行测试和演示脚本需要 Node.js 24+ 与 npm，本次使用 25.8.0。文档校验和打包需要 Python 3。

进入含 [compose.yaml](compose.yaml) 的目录，启动 Docker 后执行以下命令。七个应用容器共用一个镜像，构建一次即可。首次运行需能下载 npm 依赖及镜像。当前锁定版本的 OpenTelemetry 追踪包和 prom-client 在安装时会提示弃用，本次按锁文件安装并验证。

```sh
docker compose config --quiet
docker compose build gateway
docker compose up -d --no-build --wait --wait-timeout 100
docker compose ps
```

合计 13 个容器，含注册中心、网关、五个业务服务与六个观测组件。[本次容器状态](docs/evidence/compose-ps.txt)可供比对。Grafana 使用官方镜像 `grafana/grafana:11.2.0`，启动时自动载入[数据源](deploy/observability/grafana/provisioning/datasources/datasources.yaml)、[仪表盘](deploy/observability/grafana/dashboards/lab5-observability.json)和[告警规则](deploy/observability/grafana/provisioning/alerting/rules.yaml)。

| 入口 | 用途 |
| --- | --- |
| [业务页面](http://127.0.0.1:8083) · [健康检查](http://127.0.0.1:8083/api/system/health) | 乘客、司机操作与实例状态 |
| [Grafana 仪表盘](http://127.0.0.1:3000/d/lab5-observability/lab5) | 订单详情的黄金指标、业务结果和 SLI |
| [SLO 规则](http://127.0.0.1:3000/alerting/grafana/lab5-order-query-slo/view) · [告警列表](http://127.0.0.1:3000/alerting/list) | 查看 Normal、Pending、Firing |
| [Grafana Explore](http://127.0.0.1:3000/explore) | 选择 Loki 输入 LogQL，或选择 Tempo 输入 Trace ID |
| [Prometheus 目标](http://127.0.0.1:9090/targets) · [查询](http://127.0.0.1:9090/graph) | 确认六个采集目标为 UP，并执行 PromQL |
| [Loki 就绪检查](http://127.0.0.1:3100/ready) · [Tempo 就绪检查](http://127.0.0.1:3200/ready) | 核对日志、追踪后端是否可查询 |

默认端口仅绑定本机。Grafana 允许匿名管理员访问，Promtail 通过 Docker socket 采集日志，演示账号和密钥仅供本地教学使用。若与 Lab 4 端口冲突，可先停止 Lab 4 或按 [.env.example](.env.example) 在 `.env` 调整宿主机端口。只用 `npm start` 可运行应用进程，完整实验需要 Compose。

## 复现延迟故障

启动后让 `rider-1` 和 `driver-1` 保持无进行中订单，确保其他司机离线。使用默认容错参数和单实例查询服务。演示脚本在创建订单前检查监控后端、账号占用和已有故障，随后完成叫车、接单、连续查询、注入延迟、解除延迟与清理。

```sh
npm ci
npm run test:observability
```

实验通常耗时约 4 分钟。保持负载运行，在 Grafana 选择最近 10 分钟。脚本要求 SLI 从达标降至低于 1%，再回到至少 99%，并验证告警状态、依赖超时、三阶段的 Span 父子关系和 Loki 业务日志。成功时打印 `PASS: normal → firing → normal`。每次复跑使用新订单和 Trace ID，结果见 `.runtime/lab5/lab5-fault-summary.md` 和 `.runtime/lab5/lab5-fault.json`。仓库内的报告和截图对应 2026-12-14 的归档实验。

### 手动演示与恢复

也可打开两个业务标签页，司机上线、乘客下单、司机接单，持续查询已接单订单详情。以下三个命令分步执行。自动实验运行时无需手动切换。

```sh
node scripts/lab5-demo.mjs --status
node scripts/lab5-demo.mjs --inject
# 继续查询，等待 SLO 规则进入 Firing，随后执行恢复命令
node scripts/lab5-demo.mjs --restore
node scripts/lab5-demo.mjs --status
```

`--inject` 通过司机容器内的 `/internal/fault` 给司机资料查询增加 2 秒延迟。`--restore` 恢复到 `delay_ms=0`、`fail=false`。若强制中止实验，可用同一命令恢复，检查演示订单是否需要取消。继续查询至少 90 秒，等待熔断器放行、1 分钟窗口刷新及下一次告警评估。停止流量可能令规则因无数据转为正常，需同时核实存在流量、SLI 达标和司机资料恢复。

可用本机 Chrome 或 Edge 运行 `node scripts/lab5-capture.mjs explore`，根据刚完成的实验重新截取 Loki 与 Tempo 页面。`baseline`、`fault` 和 `recovery` 参数分别在各阶段截图，告警页采集当时的实时状态。可通过 `BROWSER_PATH` 指定浏览器，图片默认放在 `.runtime/lab5/images`。

## 数据流

```mermaid
flowchart LR
    User["乘客"] --> G["Gateway 8083"]
    G -->|订单详情| Q["Order Query 3102"]
    Q -->|司机资料| D["Driver 3103"]
    App["应用进程"] -->|JSON 日志| P["Promtail"] --> L["Loki 3100"]
    App -->|OTLP HTTP| C["Collector 4318"] --> T["Tempo 3200"]
    M["Prometheus 9090"] -->|每 5 秒抓取 /metrics| App
    F["Grafana 3000"] -->|LogQL| L
    F -->|Trace ID| T
    F -->|PromQL 与告警| M
```

[HTTP 中间件](common/http.mjs)负责入口 Span 和计时。[OpenTelemetry SDK 与 Undici](common/telemetry.mjs)负责调用方插桩和上下文传播。[日志模块](common/log.mjs)读取活动 Span，[指标模块](common/metrics.mjs)采集运行时数据。[订单查询服务](services/query/service.mjs)补充业务结果和达标判定。[司机服务](services/driver/service.mjs)提供故障开关。

## 验证和打包

```sh
npm test
npm run test:contracts
npm run test:e2e
npm run test:fault
npm run check
python3 scripts/check_docs.py
python3 scripts/package.py
```

- [101 项测试](docs/evidence/tests.tap)包含[3 项契约测试](docs/evidence/contract-tests.tap)。另有 [11 个端到端场景](docs/evidence/acceptance.json)和[独立容错实验](docs/evidence/fault-tolerance.json)。
- 启动 Compose 后可单独运行 `node scripts/scale-demo.mjs`，验证查询服务 1 → 2 → 1 的读模型一致性，见[扩缩容记录](docs/evidence/scaling.json)。观测实验使用单实例规模，请分开运行。
- `npm run check` 可离线核对归档调用链、日志、告警、仪表盘与脚本中的 SLI 公式。打包脚本在项目上级目录生成 `lab5-rideshare-submit.zip`，排除本地配置、运行数据、Git 元数据及依赖目录。
- 演示结束可运行 `docker compose down`，默认保留数据卷。Tempo 追踪保留期为 24 小时，长期复查请使用归档数据或重新实验。
