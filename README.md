# 沪行 · 网约车微服务可观测性（Lab 5）

高级软件工程第 32 组 Lab 5。在 Lab 4 的网约车微服务基础上，为 **`GET /api/orders/{id}`（order-query 组合查询）** 建立日志、指标、分布式追踪、SLO 告警与故障分析能力。

- 业务入口：**http://localhost:8083**
- Grafana：**http://localhost:3000**（匿名只读/管理，见下文）
- Prometheus：**http://localhost:9090**　Loki：**http://localhost:3100**　Tempo：**http://localhost:3200**
- 仓库：**https://github.com/CPLASF2049/Lab5-Ride-Hailing_API**（初始提交 `54c2c8d`）

![Lab5 可观测性架构](docs/architecture.png)

## 1. 小组与分工

沿用课程第 32 组。分工为本次实验安排，提交前由组员核对。

| 成员 | 学号 | 负责范围 |
| --- | --- | --- |
| 李金正 | 26113050066 | 观测接入（Trace/指标/日志）、SLO 与告警、Grafana 配置、故障实验 |
| 李思源 | 26213050248 | 业务指标埋点、日志规范、测试与报告、部署复核 |

## 2. 观测方案

| 能力 | 组件 | 实现 |
| --- | --- | --- |
| 日志 | 结构化 JSON → Promtail → **Loki** → Grafana | 每条日志含 `time`、`level`、`service`、`instance`、`trace_id`、`span_id`、`order_id`、业务动作 |
| 指标 | 各服务 `/metrics` → **Prometheus** | HTTP 请求计数/延迟直方图、依赖调用、进程 RSS/CPU/事件循环延迟、业务结果与 SLO 计数 |
| 追踪 | 应用 OTLP/JSON → **OTel Collector** → **Tempo** → Grafana | 自动生成服务端/客户端 Span，W3C `traceparent` 跨网关、order-query、driver 传播 |
| 告警 | **Grafana Alerting** | `OrderQuerySLOBreach`（完整查询占比 < 99% 持续 30s）、`OrderQueryP95LatencyHigh` |
| 故障实验 | driver-service 可开关延迟 | `POST /internal/fault` 设置 2 秒延迟，观察指标/Trace/日志并恢复 |

被观测 API 的调用链：

```text
浏览器 → Gateway → Order Query → Driver /internal/drivers/{id}
```

Order Query 对该依赖设置 **600ms 超时、最多 2 次尝试、5 次失败熔断、8 秒半开探测**，失败时返回 `partial=true` 的降级结果；这些行为同时体现在指标、Span 与日志中。

## 3. 环境要求

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Docker Desktop / Docker Engine | 24+，Compose v2 | 本次验证使用 Docker Desktop 29.8 / Compose 5.5.1 |
| Node.js | 24+（可选） | 仅在宿主机跑测试时使用 |

镜像：业务服务使用 `lab5-rideshare:local`；观测组件使用 Prometheus 2.54、Loki 3.1、Tempo 2.6、Grafana 11.2、OTel Collector 0.109、Promtail 3.1。

> **Grafana 镜像说明**：`grafana/grafana-oss:11.2.0` 官方镜像在本机镜像源下载后缺少 `defaults.ini`、邮件模板与 `build/assets-manifest.json`。仓库在 [deploy/grafana](deploy/grafana/Dockerfile) 中提供补丁镜像：补齐资源清单与邮件模板，并用 [grafana.ini](deploy/grafana/grafana.ini) 显式配置路径、SQLite、日志与匿名访问。`docker compose build` 会构建该镜像。

## 4. 启动与访问

```powershell
cd lab5-rideshare
docker compose config --quiet
docker compose build
docker compose up -d
docker compose ps          # 13 个容器运行中，业务服务为 healthy
```

首次启动后：

| 入口 | 地址 | 用途 |
| --- | --- | --- |
| 业务页面 | http://localhost:8083 | 乘客/司机双角色操作 |
| Grafana 仪表盘 | http://localhost:3000/d/lab5-observability | 四类黄金指标、业务结果、SLO |
| Grafana 告警 | http://localhost:3000/alerting/list | 告警规则与 firing/normal 状态 |
| Grafana Explore | http://localhost:3000/explore | Loki 日志、Tempo Trace 查询 |
| Prometheus | http://localhost:9090 | 原始 PromQL |
| Loki | http://localhost:3100 | LogQL API |
| Tempo | http://localhost:3200 | Trace API |

Grafana 已开启匿名 Admin（课程演示用），无需登录。

### 演示账号

`rider-1` 陈同学、`rider-2` 李同学、`driver-1` 王师傅、`driver-2` 赵师傅；初始司机离线。打开两个标签页分别选择乘客与司机。

## 5. 日志

### 格式与关联

[common/log.mjs](common/log.mjs) 输出单行 JSON：

```json
{"time":"2026-12-10T11:03:48.692Z","level":"info","service":"order-query","instance":"order-query-e6f9929132e2-3102",
 "action":"query_result","message":"query_result","trace_id":"2340f33d106a3cb64145dd072a91833c",
 "span_id":"b4607f106981a111","order_id":"ord_...","result":"full","partial":false,
 "driver_id":"driver-1","duration_ms":14,"warning":null}
```

`trace_id`/`span_id` 来自当前活动 Span，HTTP 服务端与客户端调用自动关联；`order_id`、`result`、`attempts`、`circuit` 等是补充的业务信息。

### Loki 查询

在 Grafana Explore 选择 Loki：

```logql
# 某次请求的全部服务日志
{cluster="lab5"} | json | trace_id="2340f33d106a3cb64145dd072a91833c"

# 订单查询业务结果
{service="order-query"} | json | action="query_result"

# 错误日志
{cluster="lab5"} | json | level="error"
```

Promtail 通过 Docker socket 采集本 Compose 项目的容器日志，解析 JSON 后附加 `service`、`instance`、`level` 标签，并将 `time` 作为日志时间戳。

## 6. 指标

每个服务在自身端口暴露 `/metrics`，Prometheus 每 5 秒抓取一次。核心指标：

| 指标 | 类型 | 标签 | 含义 |
| --- | --- | --- | --- |
| `http_requests_total` | counter | service、method、route、status | 请求数量，用于速率与错误率 |
| `http_request_duration_seconds` | histogram | service、method、route | 延迟分布，计算平均与 P95 |
| `dependency_requests_total` | counter | service、target、outcome | 跨服务调用结果（success/timeout/http_error/error） |
| `dependency_request_duration_seconds` | histogram | service、target | 依赖调用耗时 |
| `process_resident_memory_bytes` | gauge | — | 常驻内存（饱和度） |
| `process_cpu_seconds_total` | counter | — | CPU 时间（饱和度） |
| `nodejs_eventloop_lag_seconds` | gauge | — | 事件循环延迟（饱和度） |
| `order_query_requests_total` | counter | route、result | 业务结果：full/partial/circuit_open/sync_pending/rate_limited/not_found |
| `order_query_slo_total` | counter | outcome | good = 完整结果且 ≤1s；bad = 超时/降级/部分结果 |
| `order_query_driver_calls_total` | counter | outcome | driver 调用成功/失败/熔断 |

主要 PromQL：

```promql
# 流量
sum(rate(http_requests_total{service="order-query",route="/orders/:id"}[1m]))

# 错误率（5xx）
sum(rate(http_requests_total{service="order-query",status=~"5.."}[5m]))
  / clamp_min(sum(rate(http_requests_total{service="order-query"}[5m])), 0.001)

# 平均延迟与 P95
sum(rate(http_request_duration_seconds_sum{service="order-query",route="/orders/:id"}[5m]))
  / clamp_min(sum(rate(http_request_duration_seconds_count{service="order-query",route="/orders/:id"}[5m])), 0.001)
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="order-query",route="/orders/:id"}[5m])))

# 饱和度
process_resident_memory_bytes{service="order-query"}
rate(process_cpu_seconds_total{service="order-query"}[1m])

# 业务结果与 SLO
sum by (result) (rate(order_query_requests_total{route="/orders/:id"}[1m]))
sum(rate(order_query_slo_total{outcome="good"}[5m]))
  / clamp_min(sum(rate(order_query_slo_total[5m])), 0.001)
```

仪表盘定义：[deploy/observability/grafana/dashboards/lab5-observability.json](deploy/observability/grafana/dashboards/lab5-observability.json)，包含 SLO、请求速率、P95/平均延迟、5xx、业务 full/partial/circuit_open、依赖结果、饱和度、日志面板。

## 7. 分布式追踪

- 服务端 Span 由 [common/http.mjs](common/http.mjs) 自动创建，名称规范化为 `METHOD 路由模板`，记录 `http.status_code`、`order.id`、`query.result`、`query.duration_ms`、`query.degradation`；
- 客户端 Span 由 [common/discovery.mjs](common/discovery.mjs) 在每次服务调用时创建，记录 `peer.service`、目标实例、状态与错误；
- 网关使用相同的 `traceparent` 传播，因此一次页面请求形成 `gateway → order-query → driver` 的完整链路；
- 日志中的 `trace_id` 与 Tempo Trace 对应，可在 Grafana 中从 Trace 跳转 Loki 日志（数据源已配置 `tracesToLogsV2`）。

实际链路示例（故障时）：

| 服务 | Span | 耗时 | 属性 |
| --- | --- | --- | --- |
| gateway | GET order-query/orders/{id} | 1310ms | http.status=200 |
| order-query | GET /orders/:id | 1307ms | order.id、query.result=partial |
| order-query | GET driver/internal/drivers/driver-1 | 602ms | error.type=TimeoutError |
| order-query | GET driver/internal/drivers/driver-1 | 601ms | error.type=TimeoutError（重试） |

## 8. SLO 与告警

**SLI**：最近 1 分钟内，`/orders/:id` 请求中“完整查询”的比例。完整查询定义为 HTTP 200、`partial=false`、响应时间 ≤1 秒；超时、降级、部分结果、5xx 都计为 bad。

**SLO**：≥ **99%**。

告警规则（[rules.yaml](deploy/observability/grafana/provisioning/alerting/rules.yaml)）：

- `OrderQuerySLOBreach`：`good / total < 0.99` 持续 **30 秒** 触发；
- `OrderQueryP95LatencyHigh`：P95 > 1.5 秒持续 2 分钟触发；
- 告警标签包含 `service=order-query` 和 SLO 类型，Grafana 告警页面可直接查看 firing/normal。

实测：故障阶段完整查询占比降至 0，两个告警均进入 active；关闭延迟并恢复负载后回到 99% 以上，告警解除。

## 9. 故障实验

```powershell
# 自动执行：基线 → 注入 2s 延迟 → 等待告警 → 恢复 → 等待告警解除
node scripts/lab5-demo.mjs
```

手动方式：

```powershell
# 开启 driver 资料接口 2 秒延迟
docker compose exec -T driver node -e "fetch('http://127.0.0.1:3103/internal/fault',{method:'POST',headers:{'Content-Type':'application/json','X-Internal-Token':'lab3-local-internal'},body:JSON.stringify({delay_ms:2000})}).then(r=>r.text()).then(console.log)"

# 关闭
docker compose exec -T driver node -e "fetch('http://127.0.0.1:3103/internal/fault',{method:'POST',headers:{'Content-Type':'application/json','X-Internal-Token':'lab3-local-internal'},body:JSON.stringify({delay_ms:0})}).then(r=>r.text()).then(console.log)"
```

实验过程与证据见 [report-lab5.md](report-lab5.md)、[docs/evidence/lab5-fault.json](docs/evidence/lab5-fault.json)、[docs/evidence/lab5-fault-summary.md](docs/evidence/lab5-fault-summary.md)。

## 10. 测试

```powershell
npm test                    # 全部单元/组件/契约测试
npm run test:observability  # 故障实验（需先启动 Compose）
node scripts/check.mjs      # 源码、交付物、仪表盘与告警配置检查
python scripts/check_docs.py
```

测试覆盖原有 DDD、CQRS、容错、契约，以及新增的 Trace 上下文传播、Prometheus 指标、业务 SLO 计数、driver 故障开关与 `/metrics` 端点。

## 11. 目录

```text
lab5-rideshare/
├── compose.yaml                     # 13 个服务：业务 + 观测组件
├── common/telemetry.mjs             # W3C Trace、OTLP 导出
├── common/metrics.mjs               # Prometheus 指标注册与暴露
├── common/log.mjs                   # trace_id/span_id 结构化日志
├── services/query/service.mjs       # 组合查询、业务指标、SLO 计数
├── services/driver/service.mjs      # 司机资料与故障开关
├── deploy/observability/            # Prometheus、Loki、Tempo、Collector、Promtail、Grafana
├── deploy/grafana/                  # Grafana 补丁镜像与配置
├── scripts/lab5-demo.mjs            # 故障实验与证据采集
├── docs/architecture.png            # 观测架构图
└── report-lab5.md                   # 五部分实验报告
```

## 12. 已知边界

- 单主机、单实例观测组件；Prometheus/Loki/Tempo 未做高可用；
- 认证为演示账号 + 匿名 Grafana Admin，不适合生产；
- 指标/熔断计数按实例，扩缩容后需按实例聚合；
- Grafana 镜像需要本地构建（官方镜像在本机镜像源下载不完整），业务与观测数据均为课程演示规模。
