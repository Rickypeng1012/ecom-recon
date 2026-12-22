# 星城影像器材 · Ecom Recon 财务对账中台

> 天猫 / 抖音 / 亚马逊 3 个平台、5 家店铺：平台账单 × ERP 订单 × 银行回款 三方对账。
> 多页 Web 产品（7 个页面）+ AI 对账助手（流式对话）+ 5 步 ETL（SQL 真执行）+ 平台结算单 + 差异工作台 + 轻量 RBAC / 审计日志 + 真实账单上传。
> FastAPI + SQLite + 原生 JS/SVG（零 CDN），单容器 Docker，可一键部署 Render 免费层。
> 视觉：**方正账本（Graphite Ledger）**——直角小圆角、1px 细线网格、墨色 + 单一钴蓝强调、无渐变无毛玻璃；KPI 为连体指标条，图表为平涂细线。
> 视觉：**方正账本（Graphite Ledger）**——直角小圆角、1px 细线网格、墨色 + 单一钴蓝强调、无渐变无毛玻璃；KPI 为连体指标条，图表为平涂细线。

## 页面地图（真实路由，可直接发链接）

| 页面 | 路由 | 演示时讲什么 |
|---|---|---|
| **驾驶舱** | `/` | 6 个 KPI（GMV / 净结算 / 毛利 / 差异 / 一致率 / 数据质量，含近 6 日环比）· 每日趋势（12-12 双 12 大促标注，可切订单量）· **AI 对账简报（流式自动生成）** · 平台表现 · 店铺排行 · 差异类型分布 · 重点差异 Top4 · 对账健康度环形图 |
| **对账工作台** | `/recon` | 7 类差异逐笔筛选（类型 chips / 平台 / 店铺 / 处理状态 / 仅需人工 / 搜索 / 4 种排序，筛选条件写进 URL）；**点任意行进入订单详情页** |
| **订单 360°** | `/orders/TM-1003` | 金额对账（平台净结算 / ERP / 银行回款 / 差异条）· AI 归因（类别 / 根因 / 置信度 / 建议动作）+ **AI 深度解读（流式）** · 全链路追踪 ODS 原始行（¥ 千分位高亮）→ DWD 清洗后（rn=1/2）→ ERP & 回款 → ADS 结论 · 人工确认（确认 / 处理中 / 忽略 / 重置） |
| **平台结算单** | `/statements` | 平台 × 店铺 × 半月周期 共 10 张结算单：单号 / 应结净额 / 已回款（进度条）/ 未回款 / 差异 / 状态（已结清 / 有差异 / 待回款）；可按上下半月切换；点行跳到该店铺差异 |
| **数据管道** | `/data` | 五步流水线卡片 · 数据浏览（ODS 原始 87 行 / DWD 清洗后 85 行 / 拒收 2 行，橙色脏格式 & 黄色重复行）· 运行历史 · 日志 · **核心 SQL 现场执行**（4 条只读查询）· n8n 工作流 + 控制台回放 · API 一览 · **导入平台账单**（中文表头自动识别 → 追加批次 → 重算，可一键恢复演示数据） |
| **权限与审计** | `/audit` | 角色 × 权限矩阵（4 角色 × 8 权限点，可一键切换身份）· 操作审计日志（时间 / 操作人 / 动作 / 对象 / 详情 / 状态变化，可按类筛选）· 生产 RBAC 落地说明 |
| **AI 对账助手** | `/assistant` | 基于本期真实数据的流式对话：多轮追问、快捷提问、回答中的订单号自动变成可点链接、右侧「AI 能看到的数据」上下文面板、会话本地保存；无 Key 自动降级规则应答（同样流式） |

顶栏全局：`AI 大模型 · 16/16` 状态、结算周期、**重新抽取**（5 段流水线动画弹窗 → 自动升级大模型归因 → 当前页自动刷新）、**身份切换**（财务主管 林琳 / 财务专员 周舟 / 运营专员 陈默 / 只读审计 沈岚，演示态免登录，权限校验在服务端 403，前端只置灰提示）。

## 演示动线（照着走 6–8 分钟）

1. **`/` 驾驶舱**（30s）：`449,712.10 → 411,627.42 → 86,665.61（21.1%）`，差异 16 笔 ¥77,222.38，一致率 81.7%（67/82）；右侧 AI 简报是自己流式打出来的。
2. **点 KPI「对账差异」→ `/recon`**（60s）：按类型/平台/店铺筛选 → 点 **TM-1003** 进详情页。
3. **订单详情页**（2min）：金额对账 → 点「生成深度解读」让 AI 流式讲这笔 → 往下 ODS 原始行（`¥15,999.00` 带符号）→ DWD rn=1/2 → ERP/回款 → 人工确认「确认差异」（回驾驶舱健康度会 +1）。
4. **`/statements`**（60s）：10 张结算单，应结 411,627.42 = 已回款 408,415.51 + 未回款 3,211.91；点「待回款」那行跳该店铺差异。
5. **`/data`**（90s）：点「重新抽取」看流水线动画 → 数据浏览切 ODS / DWD / 拒收 → SQL 卡点「▶ 运行」现场出结果表 → 下载示例账单并上传（中文表头自动识别、ODS 追加批次、差异变 19 笔，新订单 TM-8001 出现）→ 「恢复演示数据」回到 16 笔 → 展开工程细节点「模拟 n8n Webhook」看控制台回放。
6. **`/audit`**（60s）：权限矩阵 → 点「切换为此身份 → 运营专员」→ 回工作台/详情页看按钮置灰、点击被拦 → curl 带 `X-Role: ops` 返回 403 → 看审计日志（谁把 TM-1003 从待处理改到已确认）。
7. **`/assistant`**（2min，高潮）：自动先问一句；再点「TM-1008 为什么退款了还在结算？」「按风险排序今天先处理哪三笔」「写一段发群里的对账日报」——回答里订单号可点回详情页。

## 演示数据（固定种子 20261222，确定性可复现）

**5 家店铺**：天猫旗舰店 / 天猫影像专营店 / 抖音官方旗舰店 / 抖音影像专营店 / Amazon 北美店；**周期** 2026-12-01 ~ 2026-12-18（含双 12 大促）。

原始 5 个 CSV：`statements_tmall.csv` 36 行 / `statements_douyin.csv` 30 行 / `statements_amazon.csv` 21 行 / `erp_orders.csv` 81 行 / `bank_settlements.csv` 79 行。
清洗：**原始 87 → 清洗 85（拒收 2：TM-9101 qty=0、DY-9201 金额 `-`；重复 3：TM-1003 / DY-2007 / AM-3016）→ 82 单去重，一致 67 单（81.7%）**。

| 指标（CNY） | 全部 | 天猫 | 抖音 | 亚马逊 |
|---|---|---|---|---|
| 订单数 | 82 | 34 | 28 | 20 |
| GMV | 449,712.10 | 102,789.00 | 226,713.00 | 120,210.10 |
| 净结算 | 411,627.42 | 96,684.38 | 213,454.29 | 101,488.75 |
| 毛利（毛利率） | 86,665.61（21.1%） | 27,905.17（28.9%） | 40,197.99（18.8%） | 18,562.45（18.3%） |
| 差异（笔 / 金额） | 16 / 77,222.38 | 6 / 32,536.67 | 5 / 19,149.72 | 5 / 25,535.99 |
| 一致率 | 81.7% | 85.3% | 82.1% | 75.0% |

| 差异类型 | 笔数 | 金额(CNY) | 典型订单 |
|---|---|---|---|
| 重复结算 `DUPLICATE_SETTLEMENT` | 3 | 41,538.58 | TM-1003 / DY-2007 / AM-3016（`ROW_NUMBER` rn>1） |
| 已退款仍结算 `REFUND_STILL_SETTLED` | 3 | 27,513.56 | TM-1008 / DY-2019 / AM-3003 |
| 平台已结·回款未到 `MISSING_PAYOUT` | 3 | 3,196.39 | TM-1015 / DY-2020 / AM-3013 |
| 平台有·ERP无单 `MISSING_IN_ERP` | 2 | 2,939.33 | DY-2012 / AM-3005（反连接） |
| ERP有单·平台无结算 `ERP_ONLY` | 1 | 1,999.00 | TM-9001 |
| 销售金额不符 `AMOUNT_MISMATCH` | 1 | 20.00 | TM-1025 |
| 回款金额不符 `PAYOUT_MISMATCH` | 3 | 15.52 | TM-1022 / DY-2025（少 3.50）、AM-3008（少 1.20 USD = 8.52 CNY） |

**结算单**（平台 × 店铺 × 半月）：10 张，应结 411,627.42、已回款 408,415.51（回款率 99.2%）、未回款 3,211.91、差异 75,223.38（不含不在平台账单侧的 ERP_ONLY 1,999）。

**口径**：GMV = Σ 去重后成交；净结算 = 成交 − 佣金 − 推广 − 退款；商品成本 = Σ（成本 + 运费），仅 ERP 状态 SETTLED 且平台有结算；毛利 = 净结算 − 成本；一致率 = 无差异单 ÷ 去重后账单单；差异 CNY = 原币 × 汇率（USD 7.10）；店铺名在清洗时归一为店铺码。

## 架构与目录

```
static/  index.html dashboard.js      → 驾驶舱 /
         recon.html recon.js          → 对账工作台 /recon
         order.html order.js          → 订单 360° /orders/{order_no}
         statements.html statements.js→ 平台结算单 /statements
         data.html data.js            → 数据管道 /data（含导入平台账单）
         audit.html audit.js          → 权限与审计 /audit
         /qr（服务端内联 SVG，segno） → 当前部署地址二维码页（扫码在别的设备打开）
         /qr（服务端内联 SVG，segno） → 当前部署地址二维码页（扫码在别的设备打开）
         assistant.html assistant.js  → AI 助手 /assistant
         base.css base.js             → 设计系统 + 顶栏 + ETL 弹窗 + SSE 流式客户端 + 悬浮提示
app/     main.py        FastAPI 路由（页面 + API）+ 口径/结算单汇总
         assistant.py   AI 助手：上下文组装（复用 main 口径）+ DeepSeek SSE 流式转发 + 规则兜底
         ai.py          LLM 差异归因：Pydantic 校验 + 3 次重试 + 规则兜底 + ai_runs 审计
         rbac.py        轻量 RBAC：4 角色 × 8 权限点 + 服务端 403 + audit_events 审计
         importer.py    平台账单导入：中文/英文表头别名映射、GBK/UTF-8、ODS 追加批次、备份与恢复
         etl.py         extract → clean（Decimal/校验/ROW_NUMBER 去重）→ load → reconcile → 指标 + 核心 SQL 常量
         seed.py        模拟数据（5 店铺、16 埋点、2 拒收、脏格式）
         db.py          SQLite 建表 / 轻量迁移（含 review_status、store）
n8n/recon_webhook_workflow.json   tests/test_recon.py（8 个用例） · docs/interview-notes.md（面试口述稿）   Dockerfile   render.yaml   .github/workflows/ci.yml
```

**关键 API**：`/api/overview` · `/api/diffs?diff_type=&platform=&store=` · `/api/order/{order_no}` · `POST /api/diffs/{order_no}/review` · `/api/statements` · `/api/explorer` · `/api/runs` · `POST /api/etl/run` · `POST /api/ai/attribute` · `POST /api/assistant/chat`（SSE）· `POST /api/webhook/n8n` · `/api/sql` + `POST /api/sql/run` · `/api/diffs/export.csv` · `/api/roles` · `/api/audit` · `POST /api/upload/statement` · `GET /api/upload/sample` · `POST /api/upload/reset` · `/healthz` · `/docs` · `/qr`（当前地址二维码页） · `/qr`（当前地址二维码页）

**权限模型（轻量 RBAC，演示态）**：请求头 `X-Role`（`lead` / `specialist` / `ops` / `auditor`，缺省 `lead`）→ 权限点（确认 / 忽略 / 处理中 / 重置 / 重跑 ETL / AI 归因 / 导出 / 导入账单）；写接口逐一手工校验，无权限返回 403；每个写操作写 `audit_events`（谁 / 角色 / 何时 / 对象 / 状态变化），订单详情页有操作时间线。完整角色矩阵与生产落地（SSO、user-role-permission、店铺级数据范围、审批流、独立审计库）见 `/audit` 页。

## AI 设计（两个能力、三层护栏）

1. **差异归因**（`/api/ai/attribute`，ETL 后自动触发 / 手动重跑）：DeepSeek 只输出 JSON → Pydantic 强校验（6 类枚举、置信度 0~1、长度）→ 最多 3 次重试 → 缺 Key 或全失败降级规则表 → 漏返回条目规则补齐 → `ai_runs` 审计（模型 / 模式 / attempts / latency / error）。实测约 3–6 秒。
2. **AI 对账助手**（`/api/assistant/chat`，SSE 流式）：上下文由后端从当前 run 实时拼装（KPI、平台/店铺、结算单、16 笔差异明细、问到订单号时附带订单 360），复用 `main` 的同一套口径，保证「AI 说的数字 = 页面数字」；系统提示禁止编造；无 Key / 调用失败自动切规则应答（同样流式）；前端把回答里的 `TM-1003` 等自动渲染为可点链接。
3. **性能与幂等**：ETL 全程 10–40ms；DWS/ADS 只保留最新 run 快照（先清空再写入，连跑两次仍是 16 笔）；冷启动只跑 seed + ETL + 规则占位，不等大模型。

## 本地运行 / 部署 / 测试

```bash
python -m venv .venv && source .venv/Scripts/activate
pip install -r requirements.txt
cp .env.example .env        # 填 LLM_API_KEY（不填走规则兜底，全部功能仍可用）
uvicorn app.main:app --port 8000
pytest -q                   # 8 passed
```

**线下面试（带平板）**：把仓库部署到 Render 后，平板 / 手机直接打开 `https://<your-app>.onrender.com`。已适配 iPad（横屏 1024×768 / 竖屏 768×1024）、Android 平板（800×1280）与手机（390px）：无横向溢出，差异表在窄屏自动隐藏次要列；`/qr` 页把当前地址生成二维码，方便让面试官在自己电脑上扫码打开。网络不通时平板上原有数据仍可读；AI 相关功能需要外网，失败自动降级规则引擎。Windows 本地演示仍可双击 `start_demo.bat`（自动起服务并打开浏览器）。详见 `docs/interview-notes.md` 第七节。

**Render**：`New +` → **Blueprint** → 选仓库 → 自动读 `render.yaml`（Docker / Free / Singapore / `/healthz`）→ 填 `LLM_API_KEY` → Apply。免费实例 15 分钟休眠，**面试前 5 分钟先打开预热**；冷启动自动 seed + ETL。
**n8n**：`n8n/recon_webhook_workflow.json`（Webhook → HTTP Request 重试 3×2s → IF diff_count>0 → 通知），页面「模拟 n8n Webhook」走同一入口并在控制台回放。
