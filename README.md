# 电商多平台核算与对账台（Ecom Recon）

> 天猫 / 抖音 / 亚马逊 三个平台的账单 × ERP 订单 × 银行回款，三方对账：
> **ODS 原始落地 → DWD 清洗去重 → DWS 指标汇总 → ADS 对账差异 → LLM 差异归因 → 单页看板**。
> FastAPI + SQLite + 单页原生 JS/SVG（零 CDN），单容器 Docker 部署，可一键部署到 Render 免费层。

## 一句话卖点

> 把采购比价里那套「解析脏表 → 统一口径 → 逐条比金额 → 人工确认」搬到电商场景：平台账单、ERP 订单、银行回款三方对账，SQL 窗口函数去重 + 反连接找漏单，大模型做差异归因（Pydantic 校验 + 重试 + 规则兜底），所有异常都能下钻到订单号。

## 数据链路

```
3 平台账单 CSV（脏数据）+ ERP 订单 + 银行回款（固定种子 20261222 生成）
        │  extract：原样落 ODS（保留 raw_json + 来源行号）
        ▼
   clean：Decimal 解析（¥/$/千分位/空格）· 币种别名归一 · 6 种日期格式 · 校验拒收
          → SQLite ROW_NUMBER() 窗口函数去重（rn>1 记重复结算）
        ▼
   reconcile：账单（去重后）× ERP × 银行回款 → CASE 判定 7 类差异 + LEFT JOIN 反连接找漏单
        ▼
   metrics：GMV / 净结算 / 成本 / 毛利 / 一致率（统一折算 CNY）→ 平台指标 + 每日趋势
        ▼
   attribute：规则引擎占位（<1ms）→ 页面点「AI 归因」/ Webhook 触发大模型归因（Pydantic + 3 次重试 + 降级）
        ▼
   单页看板 + JSON API + /docs + n8n Webhook + CSV 导出
```

## 演示数据与埋点（确定性可复现）

固定随机种子 `20261222`，启动时自动生成 `data/raw/` 下 5 个 CSV：

| 文件 | 行数 | 脏数据形态 |
|---|---|---|
| `statements_tmall.csv` | 36 | `¥` 前缀、千分位、`YYYY/MM/DD`、行尾空格/小写订单号、币种别名 `RMB` |
| `statements_douyin.csv` | 30 | `YYYY-MM-DD HH:MM:SS`、空值（推广费为空）、千分位 |
| `statements_amazon.csv` | 21 | `$` 前缀、`m/d/yyyy` 与 `yyyy-mm-dd` 混用、币种小写 `usd` |
| `erp_orders.csv` | 81 | 平台名大写、状态大小写混杂 |
| `bank_settlements.csv` | 79 | 回款日 + 渠道 |

一次 ETL 的确定性结果：

- 原始 **87** 行 → 清洗 **85** 行（拒收 **2** 行：`TM-9101` qty=0、`DY-9201` 金额为 `-`）→ 重复 **3** 行（`TM-1003` / `DY-2007` / `AM-3016`）
- 去重后 **82** 单，无差异 **67** 单，**一致率 81.7%**，差异 **16** 笔 / **¥85,930.59**

| 差异类型 `diff_type` | 笔数 | 订单 | 口径 |
|---|---|---|---|
| `DUPLICATE_SETTLEMENT` 重复结算 | 3 | TM-1003 / DY-2007 / AM-3016 | 同单多行，`ROW_NUMBER` rn>1 |
| `REFUND_STILL_SETTLED` 已退款仍结算 | 3 | TM-1008 / DY-2019 / AM-3003 | ERP=REFUNDED 但平台仍结算 |
| `MISSING_IN_ERP` 平台有·ERP无单 | 2 | DY-2012 / AM-3005 | `LEFT JOIN ... IS NULL` 反连接 |
| `AMOUNT_MISMATCH` 销售金额不符 | 1 | TM-1025 | 平台成交额与 ERP 销售额差 20.00 |
| `MISSING_PAYOUT` 平台已结·回款未到 | 3 | TM-1015 / DY-2020 / AM-3013 | 银行流水无对应回款 |
| `PAYOUT_MISMATCH` 回款金额不符 | 3 | TM-1022 / DY-2025 / AM-3008 | 少 3.50 / 3.50 / 1.20 USD（≈8.52 CNY） |
| `ERP_ONLY` ERP有单·平台无结算 | 1 | TM-9001 | ERP 有单、账单无记录 |

**口径定义**

- GMV = Σ 去重后账单成交金额（统一折算 CNY）
- 净结算 = 成交 − 佣金 − 推广费 − 退款
- 商品成本 = Σ（成本 + 运费），仅统计 ERP 状态 `SETTLED` 且平台有结算的订单
- 毛利 = 净结算 − 商品成本；毛利率 = 毛利 ÷ 净结算
- 对账一致率 = 无差异订单数 ÷ 去重后账单订单数（67 / 82 = 81.7%）
- 差异金额(CNY) = 原币差额 × 固定汇率（CNY 1.0，USD 7.10）

## 技术架构

```
浏览器（static/：index.html + app.css + app.js 原生 JS + 手写 SVG 图表，零 CDN，断网可演示）
        │ fetch JSON
        ▼
FastAPI（app/main.py）
  GET  /                     看板页面（侧边导航四视图）
  GET  /healthz              健康检查（Render health check）
  GET  /api/overview         KPI / 平台指标 / 每日趋势 / 差异分布 / 拒收明细 / 最近运行 / AI 状态 / 人工确认计数
  GET  /api/diffs            差异明细（?diff_type=…&platform=… 过滤）
  GET  /api/order/{order_no} 订单 360°：差异 + ODS 原始行 + DWD 清洗行 + ERP + 银行回款
  POST /api/diffs/{order_no}/review  人工确认：open / processing / confirmed / ignored
  GET  /api/explorer         ODS 原始行 / DWD 清洗后 / 拒收行（清洗前后对比）
  GET  /api/runs             ETL 运行历史（含每步耗时 steps）
  POST /api/etl/run          手动触发全链路（<50ms，规则归因占位）
  POST /api/ai/attribute     大模型归因（Pydantic 校验 + 3 次重试 + 规则兜底）
  POST /api/webhook/n8n      自动化入口：event=etl.run / ai.attribute
  GET  /api/sql              核心 SQL 面板（sql=实际执行语句，audit_sql=只读校验查询）
  POST /api/sql/run          现场执行只读校验查询（白名单 4 条 SELECT）
  GET  /api/diffs/export.csv 差异明细导出（UTF-8 BOM）
  GET  /docs                 FastAPI 自动 Swagger
        │
        ├── app/etl.py    extract → clean（Decimal/校验/窗口函数去重）→ load → reconcile → 指标
        ├── app/ai.py     LLM 结构化输出：Pydantic 校验 + 重试 + 规则兜底 + ai_runs 审计
        ├── app/seed.py   模拟数据生成（固定种子 + 16 个埋点 + 2 行脏数据）
        └── app/db.py     SQLite 建表与查询（WAL，支持 RECON_DATA_DIR 覆盖）
```

## 看板交互（面试时可以点的地方）

- **四个视图**（左侧导航）：`总览` / `差异工作台` / `ETL 与数据质量` / `口径 · SQL · 接口`；支持深链 `#/diffs/TM-1003` 直接打开某条差异、`#/overview?tour=1` 自动进入导览。
- **演示导览**：左下角「开始演示导览」→ 10 步剧本，自动切视图、高亮区域、第 5 步自动打开 TM-1003 抽屉；`Esc` 退出。照着点就能讲满 5–10 分钟。
- **总览**：6 张 KPI 卡可点击跳转；每日趋势可切「金额 / 订单量」并悬浮看单日明细；平台柱状图、差异类型条点击即联动筛选；健康度环形图（一致率 + 需人工 + 已确认/已忽略 + AI 引擎状态）；本期重点差异 Top3 点击下钻。
- **差异工作台**：类型 chips（带笔数）、平台、仅需人工、处理状态、搜索、4 种排序；**点击任意行 → 订单 360° 抽屉**：金额对账 → AI 归因（类别/根因/置信度条/建议动作/模型来源）→ 全链路追踪（ODS 原始行 → DWD 清洗行 rn=1/2 → ERP & 银行回款 → ADS 结论）→ 人工确认（确认 / 处理中 / 忽略 / 重置，写入 `recon_diffs.review_status`）。
- **ETL 与数据质量**：五段流水线卡片；点「重新抽取 & 核算」弹出流水线动画（逐段打勾 + 行数耗时）随后自动升级大模型归因；数据浏览三 tab（ODS 原始 87 行 / DWD 清洗后 85 行 / 拒收 2 行）——橙色 = 被清洗规则识别的脏格式（`¥`、千分位、大小写/空格、币种别名），黄色行 = 重复结算 rn=2，支持搜索（试试 `RMB`、`¥`、`usd`）。
- **口径 · SQL · 接口**：4 张 SQL 卡，「▶ 运行」在 SQLite 现场执行只读校验查询并展示结果表（3 / 15 / 1 / 3 行）；n8n 工作流图 + 请求示例 + 控制台回放（点「模拟 n8n Webhook」看每一步 200 OK → ai.attribute → IF → 通知）；API 一览。
- **AI 归因**：右上「AI 归因」或 ETL 后自动触发（约 3–6 秒），状态徽章实时显示「大模型 deepseek-chat · 16/16 条」或「规则引擎」。

**设计要点（面试可讲）**

1. **SQL 真执行**：去重（`ROW_NUMBER`）、漏单（`LEFT JOIN` 反连接）、指标聚合都在 SQLite 里真实执行，页面 SQL 面板展示的就是这些语句（`app/etl.py` 里的常量）。
2. **重跑幂等**：ODS/DWD 明细带 `run_id` 保留历史；DWS/ADS（指标、差异）是「最新 run 的快照」，每次先清空再写入——连点两次「重新抽取」差异仍是 16 笔（`tests/test_recon.py::test_rerun_is_idempotent` 守着）。
3. **冷启动不赌网络**：启动只做 seed + ETL + 规则归因占位（实测 ~10–40ms）；大模型归因走「AI 归因」按钮 / 前端自动升级 / Webhook，失败 3 次重试后降级规则引擎，页面徽章明确标注模式。
4. **LLM 归因护栏**：只要求输出 JSON 对象 `{"items":[…]} ` + Pydantic 强校验（category 六类枚举、confidence 0~1、文本长度）+ 最多 3 次尝试（退避 0.6s/1.2s）+ 漏返回/校验失败条目用规则补齐 + `ai_runs` 审计（模型、模式、attempts、latency、error）。

## 本地运行

```bash
python -m venv .venv && source .venv/Scripts/activate    # Windows Git Bash（macOS/Linux：source .venv/bin/activate）
pip install -r requirements.txt
cp .env.example .env        # 可选：填 LLM_API_KEY（不填自动降级规则引擎）
uvicorn app.main:app --reload --port 8000
# 打开 http://127.0.0.1:8000
```

验收命令：

```bash
curl -s http://127.0.0.1:8000/healthz
curl -s -X POST http://127.0.0.1:8000/api/etl/run
curl -s http://127.0.0.1:8000/api/overview
curl -s -X POST http://127.0.0.1:8000/api/webhook/n8n -H "Content-Type: application/json" -d '{"event":"etl.run","source":"n8n"}'
pytest -q
```

## 部署到 Render（免费层）

1. 把仓库推到 GitHub（本仓库）。
2. Render Dashboard → `New +` → **Blueprint** → 选仓库 → Render 读取 `render.yaml`（Docker / Free / Singapore / `/healthz` / 环境变量）→ 填 `LLM_API_KEY`（可选）→ Apply。
   （或手动：`Web Service` → Runtime 选 Docker → Plan Free → Region Singapore → Health Check Path 填 `/healthz`。）
3. 首次构建 2–4 分钟，日志出现 `Uvicorn running on http://0.0.0.0:10000` 即成功。
4. 注意：
   - 免费实例 15 分钟无访问会休眠，首次唤醒约 30–60 秒——**面试前 5 分钟先打开一次预热**；
   - 磁盘是临时的：每次冷启动自动 `seed` + 跑一次 ETL，不依赖持久盘；
   - 不填 `LLM_API_KEY` 也能运行（规则引擎模式）；填了则页面加载后自动升级为大模型归因；
   - 不要把 n8n 本体跑在 Render 免费层（内存不够），n8n 用本仓库的 workflow JSON 在内网/本地跑。

## n8n 对接

`n8n/recon_webhook_workflow.json`：`Webhook(POST recon-trigger)` → `HTTP Request POST {{$env.RECON_BASE_URL}}/api/webhook/n8n ({"event":"etl.run","source":"n8n"})`（开 Retry On Fail：3 次 / 间隔 2s）→ `IF diff_count > 0` → `Set 汇总通知内容`（可接企微/飞书/邮件）。
页面上的「模拟 n8n Webhook 触发」按钮就是同一个入口。

## 演示剧本（5 分钟 · 也可以直接点左下角「开始演示导览」自动走 10 步）

| 时间 | 动作 | 话术要点 |
|---|---|---|
| 0:00–0:30 | 打开链接，指架构 | 四层数据 ODS→DWD→DWS→ADS，FastAPI 单服务 + SQLite，Docker 部署在 Render；左侧四个视图 = 总览 / 差异工作台 / ETL 与数据质量 / 口径·SQL·接口 |
| 0:30–1:30 | 点「重新抽取 & 核算」 | 流水线动画：抽取 87 行 → 清洗 85 行 / 拒收 2 行 / 重复 3 行 → 三方对账 **16 笔差异 / ¥85,930.59**，ETL 全程几十毫秒；随后 AI 归因自动升级（约 3–6 秒） |
| 1:30–2:30 | 看 KPI + 图表 | GMV ¥463,759.10、净结算 ¥423,185.02、毛利 ¥93,037.85（22.0%）、一致率 81.7%（67/82）；口径：净结算 = 成交 − 佣金 − 推广 − 退款，毛利 = 净结算 − 成本 − 运费；点平台柱子/差异类型条会联动筛选 |
| 2:30–4:00 | 差异表挑 3 条讲，点行看 360° 抽屉 | ① TM-1003 重复结算（`ROW_NUMBER` rn>1，多结 ¥854.05）② AM-3005 平台已结/ERP 无单（反连接）③ TM-1025 成交额与 ERP 差 ¥20.00（改价未同步）；抽屉里从 ODS 原始行（¥ 千分位）→ DWD rn=1/2 → ERP/回款 → AI 归因 → 人工确认一条链讲完 |
| 4:00–4:40 | 切「ETL 与数据质量」→ 数据浏览；再切「口径·SQL·接口」点 SQL「运行」、点「模拟 n8n Webhook」 | 原始 vs 清洗后逐行对比（橙色脏格式 / 黄色重复行）；SQL 现场执行出结果表；n8n 控制台回放 200 OK → ai.attribute → IF → 通知；`/docs` 是自动生成的接口文档 |
| 4:40–5:00 | 收尾 | 真实落地把 seed 换成平台账单文件/API，SQLite 换 PostgreSQL/ClickHouse，调度用 Airflow/DolphinScheduler 或 n8n，模型接口不变 |

## 目录结构

```
ecom-recon-demo/
├── app/
│   ├── main.py            # FastAPI 入口与全部路由
│   ├── etl.py             # 抽取/清洗/去重/对账/指标 + 核心 SQL 常量
│   ├── ai.py              # LLM 归因 + Pydantic + 重试 + 规则兜底 + 审计
│   ├── seed.py            # 模拟数据生成（脏数据 + 16 个埋点）
│   └── db.py              # SQLite 建表/连接
├── static/                # 单页看板：index.html + app.css + app.js（原生 JS + 手写 SVG，零 CDN）
├── n8n/recon_webhook_workflow.json
├── tests/test_recon.py    # 16 笔差异 / 类型分布 / 幂等重跑 / 一致率 / 订单360 / 人工确认 / SQL 实跑 / API
├── .github/workflows/ci.yml
├── requirements.txt
├── Dockerfile
├── render.yaml
├── .env.example
└── README.md
```
