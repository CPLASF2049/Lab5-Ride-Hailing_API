# Lab 5：网约车平台的微服务可观测性报告

> 课程：高级软件工程　实验：Lab 5　小组：第 32 组
> 成员：李金正（26113050066）、李思源（26213050248）
> 仓库：`lab5-rideshare`　部署：Docker Compose（Docker Desktop 29.8，Linux 容器）
> 验证日期：2026-12-10

## 〇、所选服务、API 与部署环境

| 项目 | 内容 |
| --- | --- |
| 被观测服务 | **order-query**（订单查询，`services/query`） |
| 核心 API | **GET /api/orders/{id}**（组合查询，真实调用 driver-service） |
| 依赖调用 | `GET /internal/drivers/{id}`（driver-service） |
| 观测栈 | Promtail → Loki；Prometheus；OTLP Collector → Tempo；Grafana |
| 部署 | Docker Compose，13 个容器：7 个业务/治理 + 6 个观测组件 |
| Grafana | http://localhost:3000（匿名 Admin，课程演示） |
| 业务入口 | http://localhost:8083 |

选择该 API 的原因：它是 Lab 4 已实现的真实组合查询，调用链跨越 Gateway、Order Query、Driver 三个服务，既有读模型本地处理，又有外部依赖，能够覆盖延迟、错误、降级、SLO 与故障定位。

观测接入方式：

- **自动采集**：HTTP 服务端/客户端 Span、W3C `traceparent` 传播、请求计数与延迟直方图、进程 RSS/CPU/事件循环指标、日志中的 `trace_id`/`span_id`；
- **业务补充**：订单 ID、查询结果（full/partial/circuit_open）、依赖调用结果、SLO 判定、故障开关日志。

> 说明：Grafana 官方镜像在本机镜像源下载后缺少 `defaults.ini`、邮件模板与 `build/assets-manifest.json`。仓库提供 [Grafana 补丁镜像](deploy/grafana/Dockerfile) 与显式 [grafana.ini](deploy/grafana/grafana.ini)，Compose 构建后 Grafana 可正常提供仪表盘、Explore 与告警页面。

---

## 一、日志采集与检索

### 1.1 日志格式与追踪字段

[common/log.mjs](common/log.mjs) 输出单行 JSON，字段固定为：

| 字段 | 来源 | 示例 |
| --- | --- | --- |
| `time` | 记录时间（UTC） | `2026-12-10T11:49:16.960Z` |
| `level` | 日志级别 | `info` / `warn` / `error` |
| `service` | 服务名 | `order-query` |
| `instance` | 实例 ID | `order-query-b47c20bc6a36-3102` |
| `action` / `message` | 事件名与消息 | `query_result` |
| `trace_id` / `span_id` | 当前活动 Span | `ff748c2944da93f4865fe2c320f0fa28` |
| `order_id` | 业务主键 | `ord_0e6ae508-...` |
| 业务字段 | 结果、次数、耗时 | `result=partial`、`attempts=2`、`duration_ms=1307` |

`trace_id` 与 `span_id` 由 [common/telemetry.mjs](common/telemetry.mjs) 通过 `AsyncLocalStorage` 自动注入，业务代码无需手工传递。HTTP 入口与 `Discovery` 客户端都会创建 Span，因此同一次请求的网关、order-query、driver 日志共享同一个 Trace ID。

### 1.2 采集与存储

- 容器把 JSON 写到 stdout；
- **Promtail** 通过 Docker socket 发现本项目容器，解析 JSON 后附加 `service`、`instance`、`level` 标签，并以日志内 `time` 作为时间戳；
- 日志推送至 **Loki**（文件系统存储，保留 24 小时）；
- Grafana 配置 Loki 数据源，可在 Explore 中按服务、级别、Trace ID 检索。

关键配置：[deploy/observability/promtail.yaml](deploy/observability/promtail.yaml)、[deploy/observability/loki.yaml](deploy/observability/loki.yaml)、[datasources.yaml](deploy/observability/grafana/provisioning/datasources/datasources.yaml)。

### 1.3 补充的业务日志

| 事件 | 位置 | 用途 |
| --- | --- | --- |
| `query_result` | [services/query/service.mjs](services/query/service.mjs) | 记录订单 ID、full/partial/circuit_open、司机 ID、耗时、重试次数、熔断状态 |
| `driver_retry` / `driver_fallback` | 同上 | 记录依赖重试与降级原因 |
| `fault_changed` | [services/driver/service.mjs](services/driver/service.mjs) | 记录延迟/失败开关的变更 |
| 请求/错误日志 | [common/http.mjs](common/http.mjs) | 方法、路径、状态码、耗时、错误码 |

### 1.4 一次请求的日志与查询

故障阶段某次查询（Trace `d294c714b97901217432470f294c0d45`）在 Loki 中可查到：

```logql
{cluster="lab5"} | json | trace_id="d294c714b97901217432470f294c0d45"
```

返回记录（节选）：

```json
{"time":"2026-12-10T11:40:43.xxxZ","level":"info","service":"order-query","action":"driver_retry",
 "trace_id":"d294c714...","order_id":"ord_0e6ae508...","attempt":1,"code":"DEPENDENCY_UNAVAILABLE"}
{"time":"...","service":"order-query","action":"query_result","trace_id":"d294c714...",
 "order_id":"ord_0e6ae508...","result":"circuit_open","partial":true,"attempts":0,"circuit":"OPEN"}
```

日志检索界面见 [grafana-logs.png](docs/images/grafana-logs.png)，可按 Trace ID 过滤并查看同一次请求的记录。

---

## 二、指标采集与可视化

### 2.1 自动指标

每个服务在自身端口暴露 `/metrics`（Prometheus 文本格式），Prometheus 每 5 秒抓取。自动采集部分：

| 指标 | 类型 | 标签 | 用途 |
| --- | --- | --- | --- |
| `http_requests_total` | counter | service、method、route、status | 请求速率、错误率 |
| `http_request_duration_seconds` | histogram | service、method、route | 平均延迟、P95 |
| `dependency_requests_total` | counter | service、target、outcome | 依赖成功/超时/失败 |
| `dependency_request_duration_seconds` | histogram | service、target | 依赖耗时 |
| `process_resident_memory_bytes` | gauge | service | 内存饱和度 |
| `process_cpu_seconds_total` | counter | service | CPU 饱和度 |
| `nodejs_eventloop_lag_seconds` | gauge | service | 事件循环延迟 |

### 2.2 业务指标

[services/query/service.mjs](services/query/service.mjs) 在 `/orders/:id` 处理完成后记录：

- `order_query_requests_total{route="/orders/:id",result="full|partial|circuit_open|sync_pending|rate_limited|not_found"}`
- `order_query_slo_total{outcome="good|bad"}`：full 且 ≤1 秒为 good，其余为 bad
- `order_query_driver_calls_total{outcome="success|failure|circuit_open"}` 与依赖耗时直方图

这些指标直接回答“本次请求是否给用户完整结果”，而不是只看 HTTP 200。

### 2.3 主要查询与仪表盘

```promql
# 流量
sum(rate(http_requests_total{service="order-query",route="/orders/:id"}[1m]))

# 错误率
sum(rate(http_requests_total{service="order-query",status=~"5.."}[5m]))
  / clamp_min(sum(rate(http_requests_total{service="order-query"}[5m])), 0.001)

# 延迟
sum(rate(http_request_duration_seconds_sum{service="order-query",route="/orders/:id"}[5m]))
  / clamp_min(sum(rate(http_request_duration_seconds_count{service="order-query",route="/orders/:id"}[5m])), 0.001)
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="order-query",route="/orders/:id"}[5m])))

# 饱和度
process_resident_memory_bytes{service="order-query"}
rate(process_cpu_seconds_total{service="order-query"}[1m])

# 业务结果与 SLO
sum by (result) (rate(order_query_requests_total{route="/orders/:id"}[1m]))
sum(rate(order_query_slo_total{outcome="good"}[1m]))
  / clamp_min(sum(rate(order_query_slo_total[1m])), 0.001)
```

仪表盘 `Lab5 · 网约车订单查询可观测性`（[JSON](deploy/observability/grafana/dashboards/lab5-observability.json)）包含：

1. SLO 完整查询占比（1 分钟窗口，目标 99%）；
2. 请求速率；
3. P95 与平均延迟；
4. 请求速率与 5xx 比例；
5. 业务结果 full/partial/circuit_open；
6. order-query RSS/CPU；
7. driver 调用结果与耗时；
8. 订单查询日志面板。

正常状态截图：[grafana-dashboard.png](docs/images/grafana-dashboard.png)；故障状态：[grafana-dashboard-fault.png](docs/images/grafana-dashboard-fault.png)。

### 2.4 正常与异常下的指标变化

| 指标 | 正常 | 故障（driver 延迟 2s） |
| --- | --- | --- |
| 请求速率 | 约 4.1 req/s | 约 15.7 req/s（熔断快速返回） |
| 客户端 P95 | 35ms | 42ms（多数被熔断短路），最大 1362ms |
| 服务端 P95 | 19.7ms | 9.6ms（熔断后不再等待） |
| 业务结果 | full | partial / circuit_open |
| SLO（1 分钟） | 100% | 0% |

故障时 P95 反而下降，是因为熔断器打开后请求快速失败，而不是系统变快；这正是必须同时看**业务结果与 SLO**、不能只看延迟的原因。

---

## 三、分布式调用链追踪

### 3.1 接入与传播

- [common/http.mjs](common/http.mjs) 为每个 HTTP 请求创建 **SERVER Span**，名称规范化为 `METHOD 路由模板`，记录 `http.status_code`、`order.id`、`query.result` 等；
- [common/discovery.mjs](common/discovery.mjs) 为每次跨服务调用创建 **CLIENT Span**，记录 `peer.service`、目标实例、状态码与错误类型；
- 入站请求解析 W3C `traceparent`，出站请求注入新的 `traceparent`；网关也使用同一套实现，因此 Trace 从浏览器入口一直贯穿到 driver；
- Span 以 OTLP/HTTP JSON 发往 OTel Collector（4318），Collector 批量转发到 Tempo（4317）。

### 3.2 一次实际请求的完整调用链

故障阶段的慢请求（Trace `d294c714b97901217432470f294c0d45`）在 Tempo 中的 Span：

| 服务 | Span | 耗时 | 关键属性 |
| --- | --- | --- | --- |
| gateway | `GET order-query/orders/{id}` | 1330ms | `http.status_code=200` |
| order-query | `GET /orders/:id` | 1312ms | `order.id=ord_0e6ae508...`、`query.result=circuit_open` |
| order-query | `GET driver/internal/drivers/driver-1` | 602ms | `error.type=TimeoutError` |
| order-query | `GET driver/internal/drivers/driver-1` | 601ms | `error.type=TimeoutError`（重试） |
| driver | `GET /internal/drivers/:id` | 约 2s | 延迟注入，客户端在 600ms 超时 |

调用关系为 `gateway → order-query → driver`，两次 driver 调用是 order-query 的超时重试；driver 实际处理 2 秒，而客户端在 600ms 放弃，最终 order-query 返回 `partial=true`。截图：[grafana-trace.png](docs/images/grafana-trace.png)。

正常请求的 Trace 中可看到 gateway、order-query、driver 三个服务及完整父子关系；Span 上的 `order.id`、`query.result` 是补充的业务属性，用于快速判断“哪个订单、结果是否完整”。

### 3.3 与日志关联

Grafana Tempo 数据源配置了 `tracesToLogsV2`：从 Trace 可跳转 Loki 查询 `{service="..."} | json | trace_id="..."`。本次故障 Trace 在 Loki 中对应 `driver_retry`、`driver_fallback`、`query_result` 等日志，三处证据使用同一 Trace ID。

---

## 四、SLO 与告警

### 4.1 SLI 与 SLO

| 项目 | 定义 |
| --- | --- |
| SLI | 最近 **1 分钟**内 `/orders/:id` 的“完整查询”比例 |
| 完整查询 | HTTP 200 且 `partial=false` 且响应耗时 ≤ 1 秒 |
| 计入失败 | 5xx、超时、`partial=true`（含熔断/降级）、`sync_pending`、限流 |
| SLO | **≥ 99%** |
| 统计窗口 | 1 分钟（课程演示需要快速观察触发与恢复） |

选择理由：该 API 的核心价值是“给用户完整订单 + 司机资料”；只统计 200 会把降级误判为成功，因此把 `partial` 和超时显式计入 bad。1 分钟窗口便于在实验时间内看到触发与恢复，生产环境可改为 5 分钟或更长。

### 4.2 告警规则

[deploy/observability/grafana/provisioning/alerting/rules.yaml](deploy/observability/grafana/provisioning/alerting/rules.yaml)：

| 规则 | 表达式 | 持续时间 | 标签 |
| --- | --- | --- | --- |
| `OrderQuerySLOBreach` | `good[1m] / total[1m] < 0.99` | 30s | severity=warning、service=order-query、slo=full_query_ratio |
| `OrderQueryP95LatencyHigh` | `histogram_quantile(0.95, ...) > 1.5` | 2m | severity=warning、service=order-query |

告警注解包含服务名、接口和当前值，Grafana 告警页面可直接看到 firing/normal 与触发时间。

### 4.3 触发与恢复记录

| 阶段 | SLO（1 分钟） | 告警状态 |
| --- | --- | --- |
| 基线 | 100% | normal |
| 注入 2s 延迟约 75 秒 | 0% | `OrderQuerySLOBreach` **firing** |
| 关闭延迟 + 恢复负载约 70 秒 | 100% | **normal（已恢复）** |

触发截图：[grafana-alerts-firing.png](docs/images/grafana-alerts-firing.png)。原始告警对象与阶段快照保存在 [docs/evidence/lab5-fault.json](docs/evidence/lab5-fault.json) 的 `phases.fault.snapshot.alerts` 与 `phases.recovery.snapshot.alerts`。

> P95 告警在该次故障中没有触发：熔断打开后请求快速返回，P95 反而低于 1.5 秒；SLO 告警正确捕获了“结果不完整”。这也说明延迟告警与业务 SLO 告警互补。

---

## 五、基于观测数据的故障分析

### 5.1 故障设置

在 driver-service 的司机资料接口注入固定延迟：

```powershell
docker compose exec -T driver node -e "fetch('http://127.0.0.1:3103/internal/fault',{method:'POST',headers:{'Content-Type':'application/json','X-Internal-Token':'lab3-local-internal'},body:JSON.stringify({delay_ms:2000})}).then(r=>r.text()).then(console.log)"
```

order-query 的依赖超时为 600ms、最多 2 次尝试、熔断阈值 5 次/10 秒、开路 8 秒。

### 5.2 现象

| 阶段 | 请求数 | partial 比例 | SLO | 客户端 P95 | 客户端最大 | driver 失败率 |
| --- | --- | --- | --- | --- | --- | --- |
| 基线 | 234 | 0 | 100% | 35ms | 40ms | 0 |
| 故障 | 1145 | **100%** | **0%** | 42ms | **1362ms** | **0.218/s** |
| 恢复 | 961 | 0 | 100% | 12ms | 19ms | 0 |

故障阶段所有请求返回 `partial=true`，SLO 从 100% 跌到 0%，`OrderQuerySLOBreach` 进入 firing。请求速率升高、P95 降低，是熔断器短路后的表现。

### 5.3 证据

**（1）指标**

- `order_query_requests_total{result="partial"}` 在故障期间持续增长；
- `order_query_driver_calls_total{outcome="failure"}` 出现约 0.22/s 的失败；
- `order_query_slo_total{outcome="bad"}` 占满 1 分钟窗口，SLO 为 0；
- 故障解除后 `result="full"` 恢复，SLO 回到 1。

**（2）调用链**

Trace `d294c714b97901217432470f294c0d45` 显示：gateway 1330ms、order-query 1312ms、两次 driver 客户端 Span 各 600ms 且 `error.type=TimeoutError`，而 driver 端 Span 实际耗时约 2 秒。说明耗时发生在被调用的 driver，调用方在 600ms 超时并重试一次。

**（3）日志**

同一 Trace ID 在 Loki 中对应：

```text
driver_retry  attempt=1 code=DEPENDENCY_UNAVAILABLE
driver_fallback attempts=2 circuit=OPEN
query_result result=circuit_open partial=true
```

日志明确指出“重试后仍失败、熔断打开、返回降级结果”。

### 5.4 判断

1. 延迟注入在 driver-service 的 `/internal/drivers/:id`，driver Span 约 2 秒；
2. order-query 的 600ms 超时先触发，第二次尝试仍超时；
3. 连续失败使熔断器打开，后续请求快速返回 `circuit_open`，因此 P95 降低、partial 比例升高；
4. SLO 把 partial 计为 bad，正确反映了用户拿到的是不完整结果。

### 5.5 恢复

关闭延迟后持续发送正常请求：

- driver 调用恢复成功，`order_query_driver_calls_total{outcome="success"}` 增长；
- `partial` 消失，`result="full"` 恢复；
- SLO 在 1 分钟窗口内回到 100%；
- `OrderQuerySLOBreach` 从 firing 回到 normal。

恢复过程记录在 [lab5-fault.json](docs/evidence/lab5-fault.json) 的 `phases.recovery`；健康状态截图 [grafana-dashboard.png](docs/images/grafana-dashboard.png)。

---

## 六、测试、Lab4 保留与边界

### 6.1 测试

```powershell
npm test
```

结果：**82 项通过、0 失败**（[tests.tap](docs/evidence/tests.tap)）。新增 [tests/observability.test.mjs](tests/observability.test.mjs) 覆盖：

- W3C `traceparent` 解析、父子 Span 继承、响应头 Trace ID；
- Prometheus 计数器/直方图与 `/metrics` 端点；
- order-query full/SLO 业务指标；
- driver 故障开关的延迟与失败；
- 网关 `/metrics` 无鉴权访问。

Lab4 的 DDD、CQRS、Saga、容错、契约测试全部保留并通过。

### 6.2 与 Lab4 的关系

| 方面 | Lab4 | Lab5 新增 |
| --- | --- | --- |
| 业务与治理 | 注册发现、网关、容错、扩缩容 | 不变 |
| 日志 | JSON 基础日志 | 统一字段 + Trace 关联 + 业务事件 |
| 指标 | 无 | `/metrics`、四类黄金指标、业务/SLO 指标 |
| 追踪 | 无 | W3C Trace、OTLP、Tempo 全链路 |
| 告警 | 无 | Grafana SLO 与延迟告警 |
| 部署 | 7 容器 | 13 容器（新增 6 个观测组件） |

### 6.3 交付物

- 源码与配置：`common/telemetry.mjs`、`common/metrics.mjs`、`common/log.mjs`、order-query/driver 业务埋点、`compose.yaml`、`deploy/observability/`、`deploy/grafana/`；
- 观测配置：Prometheus 抓取、Loki/Promtail、Tempo、Collector、Grafana 数据源/仪表盘/告警；
- 测试：`tests/`、`contracts/`；
- 证据：`docs/evidence/`、`docs/images/`；
- 仓库：`https://github.com/CPLASF2049/Lab5-Ride-Hailing_API`，初始提交 `54c2c8d`。

### 6.4 局限

- 单主机部署，Prometheus/Loki/Tempo/Collector 均单实例，无高可用；
- Grafana 匿名 Admin 仅用于课程演示，生产需接入真实认证；
- 指标与熔断状态按实例计数，扩容后需按实例聚合；
- Grafana 基础镜像在本机镜像源不完整，仓库通过补丁镜像修复；换用完整官方镜像时补丁文件不会产生副作用；
- 日志保留 24 小时，未配置长期归档。
