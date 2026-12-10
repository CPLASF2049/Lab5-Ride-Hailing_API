"""Draw the Lab5 observability architecture with Pillow and a CJK font."""
from pathlib import Path
import math

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "architecture.png"
BG, INK, MUTED, LINE = "#F4F7FA", "#172C45", "#5A6C7E", "#C9D5E2"
BLUE, TEAL, PURPLE, ORANGE, RED, WHITE, GREEN = "#1F63AD", "#16786F", "#6D4AB0", "#A2651B", "#B33A3A", "#FFFFFF", "#2F7D4F"
FONT = "C:/Windows/Fonts/msyh.ttc"
BOLD = "C:/Windows/Fonts/msyhbd.ttc"

W, H = 1800, 1180
image = Image.new("RGB", (W, H), BG)
draw = ImageDraw.Draw(image)
fonts = {}


def font(size, bold=False):
    key = (size, bold)
    if key not in fonts:
        fonts[key] = ImageFont.truetype(BOLD if bold else FONT, size)
    return fonts[key]


def text(x, y, value, size=18, color=INK, bold=False):
    draw.text((x, y), value, font=font(size, bold), fill=color)


def width(value, size=18, bold=False):
    return draw.textlength(value, font=font(size, bold))


def box(x1, y1, x2, y2, title, lines, color=BLUE, title_size=22, body_size=16):
    draw.rounded_rectangle((x1, y1, x2, y2), radius=16, fill=WHITE, outline=color, width=2)
    draw.rounded_rectangle((x1, y1, x2, y1 + 44), radius=16, fill=color)
    draw.rectangle((x1, y1 + 30, x2, y1 + 44), fill=color)
    text(x1 + 14, y1 + 9, title, title_size, WHITE, True)
    y = y1 + 56
    for line in lines:
        text(x1 + 14, y, line, body_size, MUTED)
        y += body_size + 9


def arrow(points, color=BLUE, dashed=False, label=None, label_pos=None):
    if dashed:
        for (x1, y1), (x2, y2) in zip(points, points[1:]):
            length = math.hypot(x2 - x1, y2 - y1)
            steps = max(1, int(length // 14))
            for i in range(steps):
                if i % 2 == 0:
                    t1, t2 = i / steps, min(1, (i + 1) / steps)
                    draw.line((x1 + (x2 - x1) * t1, y1 + (y2 - y1) * t1, x1 + (x2 - x1) * t2, y1 + (y2 - y1) * t2), fill=color, width=3)
    else:
        draw.line(points, fill=color, width=3, joint="curve")
    (x1, y1), (x2, y2) = points[-2], points[-1]
    angle = math.atan2(y2 - y1, x2 - x1)
    size = 11
    draw.polygon([(x2, y2), (x2 - size * math.cos(angle - 0.42), y2 - size * math.sin(angle - 0.42)),
                  (x2 - size * math.cos(angle + 0.42), y2 - size * math.sin(angle + 0.42))], fill=color)
    if label:
        lx, ly = label_pos or ((points[0][0] + points[-1][0]) / 2, (points[0][1] + points[-1][1]) / 2 - 22)
        text(lx, ly, label, 15, color, True)


text(60, 34, "Lab 5 可观测性：日志 · 指标 · 调用链 · SLO 告警", 38, INK, True)
text(62, 86, "被观测 API：GET /api/orders/{id}（order-query 组合查询，依赖 driver-service 司机资料）", 19, MUTED)

# Request path
box(60, 140, 330, 265, "乘客 / 司机 Web", ["统一入口 :8083"], TEAL, title_size=20, body_size=15)
box(390, 140, 690, 265, "API Gateway", ["路由 / 限流 / 发现", "传播 traceparent"], PURPLE, title_size=20, body_size=15)
box(750, 140, 1080, 265, "Order Query :3102", ["组合查询 + 容错", "业务指标 / SLO"], BLUE, title_size=20, body_size=15)
box(1140, 140, 1470, 265, "Driver :3103", ["司机资料", "可开关 2s 延迟"], ORANGE, title_size=20, body_size=15)
arrow([(330, 200), (390, 200)], TEAL)
arrow([(690, 200), (750, 200)], PURPLE)
arrow([(1080, 200), (1140, 200)], BLUE)
text(60, 280, "请求链：Web → Gateway → Order Query → Driver；traceparent 在每次调用中传播", 17, MUTED)

# Observability pipeline
box(60, 330, 360, 520, "结构化日志", ["JSON: time/level/service/instance", "trace_id + span_id 自动关联", "业务: query_result / order_id"], TEAL)
box(420, 330, 720, 520, "Promtail", ["Docker 日志采集", "JSON 解析与标签", "service / level / instance"], ORANGE)
box(780, 330, 1080, 520, "Loki :3100", ["集中日志存储", "按 Trace ID / 级别检索", "Grafana LogQL"], GREEN)
box(1140, 330, 1470, 520, "Prometheus :9090", ["/metrics 每 5s 抓取", "四类黄金指标", "业务指标 + SLO"], RED)
arrow([(360, 425), (420, 425)], TEAL)
arrow([(720, 425), (780, 425)], ORANGE)
arrow([(1080, 425), (1140, 425)], GREEN, dashed=True)

# Tracing pipeline
box(60, 580, 380, 760, "应用埋点", ["HTTP 服务/客户端 Span", "traceparent 传播", "业务属性 order.id / result"], TEAL)
box(440, 580, 740, 760, "OTLP Collector", ["OTLP/HTTP 4318", "批量导出 traces", "转发到 Tempo"], PURPLE)
box(800, 580, 1100, 760, "Tempo :3200", ["Trace 查询", "跨服务调用关系", "耗时与错误"], GREEN)
box(1160, 580, 1480, 760, "Grafana :3000", ["Prometheus / Loki / Tempo", "仪表盘与 Explore", "统一告警页面"], ORANGE)
arrow([(380, 670), (440, 670)], TEAL)
arrow([(740, 670), (800, 670)], PURPLE)
arrow([(1100, 670), (1160, 670)], GREEN, dashed=True)

# SLO and fault analysis
box(60, 810, 860, 1100, "SLO 与告警（第 4 部分）", [
    "SLI：最近 1 分钟完整查询（200 + partial=false + ≤1s）占比",
    "SLO：≥ 99%；Grafana 告警 OrderQuerySLOBreach，持续 30s 触发",
    "降级/超时/部分结果计入 bad；告警详情标注服务与接口",
    "记录触发与恢复：告警状态由 firing 回到 normal",
], RED)
box(920, 810, 1720, 1100, "故障分析（第 5 部分）", [
    "注入：driver-service 司机资料接口固定延迟 2000ms",
    "现象：P95 上升、partial 比例升高、SLO 跌破 99%、告警 firing",
    "证据：Prometheus 指标 + Tempo 慢 Trace + Loki 按 trace_id 日志",
    "判断：order-query 的 driver 调用超时并重试，降级返回 partial",
    "恢复：关闭延迟后负载恢复，SLO 回到 99% 以上，告警解除",
], TEAL)

text(60, 1128, "证据：docs/evidence/lab5-fault.json、lab5-fault-summary.md；配置：deploy/observability/", 16, MUTED)
OUT.parent.mkdir(parents=True, exist_ok=True)
image.save(OUT, "PNG")
print(f"wrote {OUT} ({W}x{H})")
