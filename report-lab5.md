# Lab 5 · 网约车平台的微服务可观测性

高级软件工程第 32 组　2026 年 12 月 14 日

| 成员 | 学号 |
| --- | --- |
| 李金正 | 26113050066 |
| 李思源 | 26213050248 |
| 陈星岩 | 26113050014 |

**实验结论**　当司机资料接口延迟 2 秒时，704 次订单详情查询全部返回 HTTP 200，也全部缺少司机资料。熔断器让其中 688 次查询快速返回，客户端 P95 从 22 ms 降到 12 ms。只有把资料完整性纳入目标，才能在这次实验中识别全部受影响的请求。Grafana 的完整查询告警在 20:08:40 触发，20:10:40 自动解除。

**观测范围**　乘客调用 `GET /api/orders/{id}`，网关转给 `order-query` 的 `GET /orders/:id`。查询服务读取订单投影，已接单时经 `GET /internal/drivers/:id` 获取司机资料。选择这一接口是因为用户可能拿到可用的订单状态，却无法查看接单司机的信息。

本次从 [Lab 5 仓库基线 11d7e03](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API/commit/11d7e03a8ecf34630a5c99df2ec429f0fa0dadbb) 出发，合入本地 Lab 4 `e1c6bd7` 的相关修复。本报告对应的代码与实验记录见提交 [5017b1e](https://github.com/CPLASF2049/Lab5-Ride-Hailing_API/commit/5017b1e9c5ed191824072de1764e4359df3746af)。部署、分工和版本说明见 [README](README.md)。以 [Compose 配置](compose.yaml)启动单实例查询服务，使用 [13 个容器](docs/evidence/compose-ps.txt)。下文时间为北京时间，原始 JSON 使用 UTC，时间戳以 `Z` 结尾。[实验数据](docs/evidence/lab5-fault.json)按 `baseline`、`fault`、`recovery` 保存同一订单的三组证据。

## 一、日志采集与检索

### 自动关联与业务日志

[公共日志模块](common/log.mjs)按行输出 JSON，记录 `time`、`level`、`service`、`instance`、`action` 和 `message`。请求处理期间，日志模块从 OpenTelemetry 的活动 Span 读取 `trace_id` 与 `span_id`。启动等没有活动 Span 的日志省略这两个字段。业务处理器只补充订单号、司机号、耗时、尝试次数、告警码等上下文。

[Promtail 配置](deploy/observability/promtail.yaml)按 Compose 项目筛选容器，用日志的 `time` 作为时间戳，以 `cluster`、`service`、`instance` 和 `level` 等标签写入 [Loki](deploy/observability/loki.yaml)。订单号和 Trace ID 保留在 JSON 正文中，避免为每一次请求建立新的日志流。Grafana 的 [Loki 与 Tempo 数据源](deploy/observability/grafana/provisioning/datasources/datasources.yaml)支持双向关联。

| 位置 | 补充的事件 | 用于判断 |
| --- | --- | --- |
| [网关](services/gateway/service.mjs) | `order_detail` | 客户端收到的状态码和处理请求的目标实例 |
| [查询服务](services/query/service.mjs) | `driver_retry`、`driver_fallback` | 哪次调用超时、是否重试、耗尽多少次尝试 |
| 查询服务 | `query_result` | 每次详情请求的结果、用时、降级原因、SLO 判定 |
| [司机服务](services/driver/service.mjs) | `profile_fault`、`profile_lookup` | 请求到达了哪个司机实例，当时延迟开关的值 |

### 从一条 Trace 取回日志

在 Grafana Explore 选择 Loki，时间范围设为 2026-12-14 20:07:55 至 20:08:10。第一条查询返回同一次请求在三个服务的 6 条日志，第二条缩小到查询服务的 3 条警告。复跑时请替换为新实验的时间段和 Trace ID。

```logql
{cluster="lab5",service=~"gateway|order-query|driver"} | json | trace_id="503e471c1bdb0625a009f3d7ffe6d888"
```

```logql
{cluster="lab5",service="order-query",level="warn"} | json | trace_id="503e471c1bdb0625a009f3d7ffe6d888"
```

[原始数据](docs/evidence/lab5-fault.json)中 `phases.fault.logs` 的三条查询服务日志共享 Span `11582e3baf017671`。先出现 `TimeoutError`，随后第 2 次尝试也失败，最终响应记录了 `partial=true` 和 `slo=bad`。

```jsonl
{"cause":"TimeoutError","driver_id":"driver-1","attempt":1,"code":"DEPENDENCY_UNAVAILABLE","time":"2026-12-14T12:08:01.301Z","level":"warn","service":"order-query","instance":"order-query-aed1ffc94776-3102","action":"driver_retry","message":"服务 driver 暂时不可用，请稍后重试","trace_id":"503e471c1bdb0625a009f3d7ffe6d888","span_id":"11582e3baf017671"}
{"cause":"TimeoutError","driver_id":"driver-1","code":"DEPENDENCY_UNAVAILABLE","attempts":2,"elapsed_ms":1304,"circuit":"CLOSED","time":"2026-12-14T12:08:02.003Z","level":"warn","service":"order-query","instance":"order-query-aed1ffc94776-3102","action":"driver_fallback","message":"driver_fallback","trace_id":"503e471c1bdb0625a009f3d7ffe6d888","span_id":"11582e3baf017671"}
{"order_id":"ord_2f508d73-9895-4ad7-b6a3-76cd5dd9fb2c","status":200,"result":"partial","slo":"bad","partial":true,"driver_id":"driver-1","duration_ms":1306,"attempts":2,"circuit":"CLOSED","warning":"DRIVER_UNAVAILABLE","time":"2026-12-14T12:08:02.004Z","level":"warn","service":"order-query","instance":"order-query-aed1ffc94776-3102","action":"query_result","message":"query_result","trace_id":"503e471c1bdb0625a009f3d7ffe6d888","span_id":"11582e3baf017671"}
```

![Grafana Explore 按 Trace ID 找到三个服务的 6 条关联日志](docs/images/grafana-logs.png)

## 二、指标采集与可视化

### 采集与统计口径

[Prometheus](deploy/observability/prometheus.yaml)每 5 秒抓取网关和五个业务服务的 `/metrics`。公共 [HTTP 中间件](common/http.mjs)在响应结束时统一记录处理用时、路由模板和状态码，[指标模块](common/metrics.mjs)使用 `prom-client` 的 Counter、Histogram 和 `collectDefaultMetrics`。延迟以秒计，分桶覆盖 5 ms 至 10 s，其中含 600 ms、1 s 和 1.5 s 三个边界。聚合使用路由模板，订单号只出现在日志、Trace 和响应中。

| 观测项 | 采集方式 | 含义 |
| --- | --- | --- |
| 流量 | HTTP 中间件计数 | 详情路由每秒完成的请求数 |
| 延迟 | HTTP 中间件记录直方图 | 平均耗时和由桶分布估算的 P95 |
| 错误 | HTTP 计数与业务补充 | 分别展示 HTTP 5xx 比例和未达标查询比例，后者包含降级 200 |
| 饱和度 | 运行时自动采集 | RSS 与每秒消耗的 CPU 秒数，辅助判断资源压力，另采集事件循环延迟 |
| 业务结果 | `observeDetail` 回调 | `order_query_requests_total` 按 `result` 分类，`order_query_slo_total` 按 `good/bad` 计数 |
| 依赖结果 | [服务发现客户端](common/discovery.mjs)与查询服务 | `dependency_requests_total` 按真实调用尝试计数，`order_query_driver_calls_total` 按一次资料获取的最终结果计数 |

### 主要 PromQL

每段独立执行。请求量、5xx 与延迟均限定为 `order-query` 的详情路由。HTTP 5xx 尚未出现时，分子按零处理。SLI 的无流量处理见第四部分。

```promql
# 流量，次/秒
sum(rate(http_requests_total{service="order-query",route="/orders/:id"}[1m]))

# 平均耗时，秒
sum(rate(http_request_duration_seconds_sum{service="order-query",route="/orders/:id"}[1m])) / sum(rate(http_request_duration_seconds_count{service="order-query",route="/orders/:id"}[1m]))

# P95，秒
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="order-query",route="/orders/:id"}[1m])))

# HTTP 5xx 占比
(sum(rate(http_requests_total{service="order-query",route="/orders/:id",status=~"5.."}[1m])) or vector(0)) / sum(rate(http_requests_total{service="order-query",route="/orders/:id"}[1m]))

# 进程 RSS 字节与 CPU 核数
process_resident_memory_bytes{service="order-query"}
rate(process_cpu_seconds_total{service="order-query"}[1m])

# 业务结果速率，包含完整、尝试后降级、直接熔断等结果
sum by (result) (rate(order_query_requests_total{route="/orders/:id"}[1m]))

# 查询服务等待司机资料超时的调用次数/秒
sum(rate(dependency_requests_total{service="order-query",target="driver",outcome="timeout"}[1m])) or vector(0)
```

[仪表盘 JSON](deploy/observability/grafana/dashboards/lab5-observability.json)包含 10 个面板。下表取各阶段结束时同一时刻查询的快照。速率和延迟取最近 1 分钟，RSS 为瞬时值。不同采样窗口和取整会让图上读数略有差异。

| 指标 | 正常 20:08:00 | 故障 20:09:16 | 恢复 20:10:46 |
| --- | ---: | ---: | ---: |
| 请求速率（次/秒） | 9.67 | 9.64 | 9.85 |
| 查询服务平均耗时（ms） | 5.06 | 7.48 | 3.51 |
| 查询服务 P95（ms） | 9.90 | 4.80 | 8.60 |
| HTTP 5xx 占比 | 0% | 0% | 0% |
| 未达标占比 | 0% | 100% | 0% |
| 尝试后返回部分结果（次/秒） | 0 | 0.109 | 0 |
| 熔断直接返回（次/秒） | 0 | 9.527 | 0 |
| 司机资料调用超时（次/秒） | 0 | 0.109 | 0 |
| RSS（MiB） | 116.39 | 119.56 | 128.20 |
| CPU（核） | 0.047 | 0.022 | 0.032 |

故障期间流量基本不变，少数超时拉高均值。多数请求在熔断器处提前结束，P95 下降，业务未达标占比却达到 100%。CPU 消耗下降，RSS 缓慢增大且恢复时仍在增长，单凭这两项无法解释与故障开关同步的服务退化。

**正常阶段**

![正常时详情查询达标率 100%，服务端 P95 约 9.90 ms](docs/images/grafana-dashboard.png)

**故障阶段**

![司机资料延迟时达标率降至 0%，出现部分结果和熔断](docs/images/grafana-dashboard-fault.png)

## 三、分布式调用链追踪

### 插桩和传播

[依赖清单](package.json)与[追踪接入](common/telemetry.mjs)使用 OpenTelemetry Node SDK、W3C 上下文传播和 Undici 插桩。公共 HTTP 入口和网关在接收请求时提取 `traceparent`，统一创建 SERVER Span，并在响应头返回 `X-Trace-Id`。服务间使用 `serviceFetch` 发起请求，Undici 插桩自动建立 CLIENT Span 并注入其上下文。下游 SERVER Span 的直接父级是对应的 CLIENT Span。该插桩限定业务客户端，避免把注册心跳和导出操作纳入本次调用。

查询服务补充 `order.id`、`query.result`、`query.slo`、`query.duration_ms` 和降级时的 `query.attempts`、`query.circuit`。司机服务补充 `driver.id` 与 `fault.delay_ms`。SDK 批量导出到 `otel-collector:4318`，经 [Collector](deploy/observability/otel-collector.yaml) 以 OTLP/gRPC 转发至 `tempo:4317`。Grafana 通过 [Tempo](deploy/observability/tempo.yaml) 的 3200 端口查询。

### 一次故障请求的全部 7 个 Span

Trace ID 为 `503e471c1bdb0625a009f3d7ffe6d888`，订单为 `ord_2f508d73-9895-4ad7-b6a3-76cd5dd9fb2c`。按调用关系排列。A 和 B 的 HTTP 200 表明网关成功取得查询响应，D 和 F 的错误才揭示司机资料缺失的原因。

| 序号 | 父级 | 服务与操作 | Span ID | 耗时（ms） | 结果 |
| --- | --- | --- | --- | ---: | --- |
| A | 根 | gateway SERVER `GET /api/orders/:id` | `870f291a597190b8` | 1306.58 | OK，200 |
| B | A | gateway CLIENT → order-query | `b5375dd56fc3244a` | 1305.89 | UNSET，200 |
| C | B | order-query SERVER `GET /orders/:id` | `11582e3baf017671` | 1305.50 | OK，200，partial，bad |
| D | C | order-query CLIENT → driver，第 1 次 | `901f125c43379cf8` | 601.28 | ERROR，等待超时 |
| E | D | driver SERVER `GET /internal/drivers/:id` | `eff1ffc3b65d148f` | 2000.63 | OK，200，延迟 2000 ms |
| F | C | order-query CLIENT → driver，重试 | `3e76ac2cf871a60c` | 599.98 | ERROR，等待超时 |
| G | F | driver SERVER `GET /internal/drivers/:id` | `ec5207f684248abd` | 2001.96 | OK，200，延迟 2000 ms |

![Tempo 的完整调用树，两次客户端超时与两个仍在执行的司机服务 Span](docs/images/grafana-trace.png)

自动插桩在成功的客户端调用上保留默认状态 `UNSET`。两个错误 Span 均记录 `The operation was aborted due to timeout`。第一次等待约 600 ms，退避 100 ms 后重试，又等待约 600 ms。查询服务在约 1.31 秒时返回降级结果。司机端仍继续处理，第二个司机 Span 在整条 Trace 开始约 2.71 秒后结束。这个时间包含调用方放弃等待后的处理，不能当作用户等待时间。

正常样本 `ba498bb40df45584650db5a5c43bb359` 和恢复样本 `a0d0ad64078f2ead93a8506940b01fa9` 各有 5 个 Span，仅调用司机服务一次，对应客户端 Span 分别耗时 1.99 ms 和 0.71 ms。[验证脚本](scripts/lab5-evidence.mjs)逐一核对父子 ID、司机端延迟、订单号和查询日志，关联方式见第一部分。

## 四、SLO 与告警

**目标**　最近 1 分钟到达 `order-query` 并匹配 `GET /orders/:id` 的请求中，至少 99% 在 1 秒内返回完整结果。正常阶段的处理耗时仅为毫秒级，1 秒可容纳正常抖动，同时能识别两次超时造成的等待。按每秒约 10 次请求估算，一个窗口约有 600 次查询，允许约 6 次未达标。短窗口有利于课堂演示触发和恢复。

**SLI**　每次详情查询在路由结束时恰计一次。分母为该路由的全部请求。分子要求 HTTP 200、订单存在、版本满足要求、无降级且服务端用时不超过 1 秒。已分配司机时必须包含司机资料，尚未派单时允许没有司机。投影待同步、限流、4xx、5xx、超时降级、直接熔断和完整但过慢的响应都计入 `bad`。当前订单、历史列表及在网关被拒绝的请求不在此服务级指标内。

```promql
sum(rate(order_query_slo_total{outcome="good"}[1m])) / (sum(rate(order_query_slo_total[1m])) > 0)
```

两个结果计数器从零开始暴露，避免只有失败请求时缺少分子。分母的 `> 0` 采用 PromQL 过滤语义，无流量时不计算比值。Grafana 的 `noDataState: OK` 避免空闲误报。因此恢复验证还要求持续有请求、SLI 有数值且完整结果真实返回。

[Grafana 告警配置](deploy/observability/grafana/provisioning/alerting/rules.yaml)每 30 秒评估一次，标签标记 `service=order-query` 和 `route=/orders/:id`。

| 规则 | 条件 | 本次观测 |
| --- | --- | --- |
| `OrderQuerySLOBreach` | 1 分钟 SLI 低于 0.99，持续 30 秒 | Normal → Pending → Firing → Normal |
| `OrderQueryP95LatencyHigh` | 5 分钟服务端 P95 超过 1.5 秒，持续 2 分钟 | 各阶段均未触发 |

取 `phases.*.history` 中 Grafana 返回的 `lastEvaluation` 作为评估时刻。采样程序约每 5 秒轮询一次，页面截图、Prometheus 快照与规则评估时间各自独立。

| 评估时间 | SLO 规则状态 | 解释 |
| --- | --- | --- |
| 20:07:40 | Normal | 已建立正常流量 |
| 20:08:10 | Pending | 1 分钟窗口内的未达标比例超过 1% |
| 20:08:40 | Firing | 连续 30 秒低于目标 |
| 20:10:40 | Normal | 持续查询下达标率恢复，告警解除 |

| 触发 | 解除 |
| --- | --- |
| [![Grafana 显示 Firing](docs/images/grafana-alerts-firing.png)](docs/images/grafana-alerts-firing.png) | [![Grafana 显示 Normal](docs/images/grafana-alerts-normal.png)](docs/images/grafana-alerts-normal.png) |

## 五、基于观测数据的故障分析

### 实验设置和操作

1. 按 [README](README.md) 启动系统并运行 `npm run test:observability`。[实验脚本](scripts/lab5-demo.mjs)让 `rider-1` 下单，`driver-1` 接单，等查询投影显示 `ACCEPTED` 后再施压。
2. 四个并发任务连续查询同一订单，每个任务在收到一次响应后等待 400 ms。正常阶段持续至少 60 秒。20:08:00 通过内部接口把司机资料延迟设为 2000 ms，保持 `fail=false`。仅资料查询受影响。
3. 查询端每次超时 600 ms，正常最多尝试 2 次，重试间隔 100 ms。10 秒内连续 5 次失败后打开熔断器，8 秒后允许半开探测。故障阶段持续至少 75 秒并验证告警。
4. 20:09:16 把延迟归零，继续发送请求，直至拿到完整响应、SLI 达标且告警解除。实验最后取消测试订单，并恢复原先的司机在线状态。

### 现象

[三阶段统计](docs/evidence/lab5-fault-summary.md)覆盖 2,172 次订单详情请求。客户端耗时按阶段内所有样本计算，包含网关和网络。第二部分的服务端 P95 仅统计查询服务，按最近 1 分钟的直方图估算。

| 阶段 | 请求数 | 完整 | 部分 | 其中直接熔断 | 客户端 P95 / 最大值（ms） | 结束时 1 分钟 SLI |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 正常 | 584 | 584 | 0 | 0 | 22 / 40 | 100% |
| 故障 | 704 | 0 | 704 | 688 | 12 / 1313 | 0% |
| 恢复 | 884 | 829 | 55 | 55 | 15 / 24 | 100% |

### 证据与判断

- **先看业务指标。** 故障期间 5xx 始终为零，结束时每秒约 9.53 次直接熔断、0.11 次尝试后降级。两者合计与详情请求速率约 9.64 次/秒吻合。
- **再定位调用。** 选取确实调用司机资料接口的 Trace `503e471c1bdb0625a009f3d7ffe6d888`。司机服务两次接到请求，均记录固定延迟。查询服务两次均在约 600 ms 放弃等待。可据此定位到司机资料处理过慢。
- **用日志核实分支。** 同一 Trace 下依次出现 `profile_fault`、`driver_retry`、再次 `profile_fault`、`driver_fallback` 和 `query_result`。该次请求发生在熔断器关闭时，尝试两次后返回 `DRIVER_UNAVAILABLE`。后续直接熔断的请求尝试次数为零。704 次中只有 16 次实际尝试获取司机资料，快速降级占 97.73%，因此只看 P95 或 5xx 会漏掉此次故障。

### 恢复

去掉延迟后，熔断器仍短暂保持打开，恢复阶段有 55 次直接降级。约 5.3 秒后采集到首个完整样本 `a0d0ad64078f2ead93a8506940b01fa9`。最后一分钟仍有 9.85 次/秒的流量，超时和熔断速率均降至零，SLI 恢复 100%。Grafana 自动解除告警。恢复阶段整体完整率为 829/884，即 93.78%，它包含熔断器等待探测的时间。

本次验证限于单机、单查询实例和固定延迟。HTTP 状态、耗时与业务完整性需要一起看，才能区分依赖故障、熔断保护和真实恢复。
