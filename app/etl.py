"""ETL 全链路：extract → clean（Decimal 解析 + 校验 + SQL 窗口函数去重）→ load → reconcile → 指标 → 规则归因占位。

设计要点（面试可讲）：
- 金额用 Decimal 解析、四舍五入到分；币种别名归一、6+ 种日期格式兼容；
- 去重（ROW_NUMBER）与漏单（LEFT JOIN 反连接）在 SQLite 里真实执行，页面 SQL 面板贴的就是这些语句；
- ODS/DWD 明细带 run_id 保留历史（可追溯每次运行）；DWS/ADS（指标、差异）只保留最新 run 的快照，
  每次运行先清空再写入，重复点「重新抽取」不会叠加旧差异；
- 归因默认走规则引擎占位（<1ms），大模型归因由 /api/ai/attribute 按需触发（冷启动不阻塞、不赌网络）。
"""
from __future__ import annotations

import csv
import json
import threading
import time
import uuid
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from app import ai, db, seed

ETL_LOCK = threading.Lock()
CENT = Decimal("0.01")
FX: dict[str, Decimal] = {"CNY": Decimal("1"), "USD": Decimal("7.10")}

CURRENCY_ALIASES = {
    "CNY": "CNY", "RMB": "CNY", "¥": "CNY", "￥": "CNY", "元": "CNY",
    "USD": "USD", "US$": "USD", "$": "USD",
}
DATE_FORMATS = (
    "%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y", "%Y-%m-%d %H:%M:%S",
    "%Y/%m/%d %H:%M:%S", "%m/%d/%Y %H:%M:%S", "%Y.%m.%d", "%Y%m%d",
)
STATEMENT_FILES = (
    ("tmall", "statements_tmall.csv"),
    ("douyin", "statements_douyin.csv"),
    ("amazon", "statements_amazon.csv"),
)

# ---------------------------------------------------------------------------
# 核心 SQL（页面 /api/sql 展示的就是这里被真实执行的语句）
# ---------------------------------------------------------------------------

SQL_DEDUPE = """
-- 去重：同一 (platform, order_no) 多行 → ROW_NUMBER 排名，rn>1 标记为重复结算
INSERT INTO clean_statements (
    run_id, platform, store, order_no, statement_date, sku, qty, gross_amount, commission,
    promo_fee, refund_amount, net_settlement, currency, is_duplicate, dup_rank, row_no
)
SELECT :run_id, platform, store, order_no, statement_date, sku, qty, gross_amount, commission,
       promo_fee, refund_amount, net_settlement, currency,
       CASE WHEN rn > 1 THEN 1 ELSE 0 END AS is_duplicate,
       rn AS dup_rank,
       row_no
FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY platform, order_no ORDER BY row_no) AS rn
    FROM stg_clean s
)
ORDER BY row_no;
"""

SQL_RECONCILE = """
-- 三方对账：账单（去重后汇总）× ERP 订单 × 银行回款，按优先级判定差异类型
WITH stmt AS (
    SELECT platform, order_no, MAX(store) AS store, MAX(currency) AS currency,
           SUM(CASE WHEN dup_rank = 1 THEN gross_amount ELSE 0 END)   AS gross_amount,
           SUM(CASE WHEN dup_rank = 1 THEN net_settlement ELSE 0 END) AS net_settlement,
           SUM(CASE WHEN dup_rank > 1 THEN net_settlement ELSE 0 END) AS dup_net,
           SUM(CASE WHEN dup_rank > 1 THEN 1 ELSE 0 END)              AS dup_extra
    FROM clean_statements
    WHERE run_id = :run_id
    GROUP BY platform, order_no
),
bank AS (
    SELECT order_no, SUM(received_amount) AS received_amount
    FROM bank_settlements
    GROUP BY order_no
),
joined AS (
    SELECT s.platform, s.store, s.order_no, s.currency, s.gross_amount, s.net_settlement, s.dup_net, s.dup_extra,
           e.order_no AS erp_no, e.sale_amount AS erp_sale, e.order_status, e.currency AS erp_currency,
           b.order_no AS bank_no, b.received_amount
    FROM stmt s
    LEFT JOIN erp_orders e ON e.order_no = s.order_no
    LEFT JOIN bank b       ON b.order_no = s.order_no
)
SELECT *
FROM (
    SELECT joined.*,
           CASE
               WHEN dup_extra > 0                                     THEN 'DUPLICATE_SETTLEMENT'
               WHEN erp_no IS NULL                                    THEN 'MISSING_IN_ERP'
               WHEN order_status = 'REFUNDED' AND net_settlement > 0.005 THEN 'REFUND_STILL_SETTLED'
               WHEN ABS(gross_amount - erp_sale) >= 0.005             THEN 'AMOUNT_MISMATCH'
               WHEN bank_no IS NULL                                   THEN 'MISSING_PAYOUT'
               WHEN ABS(net_settlement - received_amount) >= 0.005   THEN 'PAYOUT_MISMATCH'
               ELSE NULL
           END AS diff_type
    FROM joined
)
WHERE diff_type IS NOT NULL
ORDER BY platform, order_no;
"""

SQL_ERP_ONLY = """
-- 反连接：ERP 有单、平台账单无结算（LEFT JOIN ... IS NULL）
SELECT e.platform, e.store, e.order_no, e.currency, e.sale_amount, e.order_status
FROM erp_orders e
LEFT JOIN (
    SELECT DISTINCT order_no
    FROM clean_statements
    WHERE run_id = :run_id
) s ON s.order_no = e.order_no
WHERE s.order_no IS NULL
ORDER BY e.platform, e.order_no;
"""

SQL_PLATFORM_METRICS = """
-- 平台指标：GMV / 净结算 / 成本 / 毛利 / 差异 / 一致率（统一折算 CNY，USD×7.10）
WITH stmt AS (
    SELECT * FROM clean_statements WHERE run_id = :run_id
),
agg AS (
    SELECT platform,
           COUNT(DISTINCT order_no) AS orders,
           ROUND(SUM(CASE WHEN dup_rank = 1 THEN gross_amount ELSE 0 END), 2)   AS gmv,
           ROUND(SUM(CASE WHEN dup_rank = 1 THEN commission ELSE 0 END), 2)     AS commission,
           ROUND(SUM(CASE WHEN dup_rank = 1 THEN promo_fee ELSE 0 END), 2)      AS promo_fee,
           ROUND(SUM(CASE WHEN dup_rank = 1 THEN refund_amount ELSE 0 END), 2)  AS refund_amount,
           ROUND(SUM(CASE WHEN dup_rank = 1 THEN net_settlement ELSE 0 END), 2) AS net_settlement
    FROM stmt
    GROUP BY platform
),
fx AS (
    SELECT platform, CASE MAX(currency) WHEN 'USD' THEN 7.10 ELSE 1.0 END AS fx
    FROM stmt GROUP BY platform
),
cost AS (
    SELECT s.platform,
           ROUND(SUM((e.cost_amount + e.shipping_cost)
                     * CASE e.currency WHEN 'USD' THEN 7.10 ELSE 1.0 END), 2) AS cost_cny
    FROM (SELECT DISTINCT platform, order_no FROM stmt WHERE dup_rank = 1) s
    JOIN erp_orders e ON e.order_no = s.order_no AND e.order_status = 'SETTLED'
    GROUP BY s.platform
),
diffs AS (
    SELECT platform,
           COUNT(*) AS diff_count,
           ROUND(SUM(diff_amount_cny), 2) AS diff_amount_cny,
           SUM(CASE WHEN order_no IN (SELECT order_no FROM stmt) THEN 1 ELSE 0 END) AS stmt_diff_count
    FROM recon_diffs
    WHERE run_id = :run_id
    GROUP BY platform
)
SELECT a.platform,
       a.orders,
       ROUND(a.gmv * f.fx, 2)              AS gmv,
       ROUND(a.commission * f.fx, 2)       AS commission,
       ROUND(a.promo_fee * f.fx, 2)        AS promo_fee,
       ROUND(a.refund_amount * f.fx, 2)    AS refund_amount,
       ROUND(a.net_settlement * f.fx, 2)   AS net_settlement,
       ROUND(COALESCE(c.cost_cny, 0), 2)   AS cost_amount,
       ROUND(a.net_settlement * f.fx - COALESCE(c.cost_cny, 0), 2) AS gross_profit,
       ROUND((a.net_settlement * f.fx - COALESCE(c.cost_cny, 0))
             / NULLIF(a.net_settlement * f.fx, 0), 4)              AS gross_margin,
       COALESCE(d.diff_count, 0)           AS diff_count,
       COALESCE(d.diff_amount_cny, 0)      AS diff_amount_cny,
       ROUND(CAST(a.orders - COALESCE(d.stmt_diff_count, 0) AS REAL) / a.orders, 4) AS match_rate
FROM agg a
JOIN fx f ON f.platform = a.platform
LEFT JOIN cost c  ON c.platform = a.platform
LEFT JOIN diffs d ON d.platform = a.platform
ORDER BY a.platform;
"""

SQL_DAILY = """
-- 每日趋势：GMV / 净结算（去重后按日聚合，统一 CNY）
INSERT INTO daily_metrics (run_id, date, platform, orders, gmv, net_settlement)
SELECT :run_id, statement_date, platform,
       COUNT(DISTINCT order_no),
       ROUND(SUM(CASE WHEN dup_rank = 1 THEN gross_amount ELSE 0 END)
             * CASE MAX(currency) WHEN 'USD' THEN 7.10 ELSE 1.0 END, 2),
       ROUND(SUM(CASE WHEN dup_rank = 1 THEN net_settlement ELSE 0 END)
             * CASE MAX(currency) WHEN 'USD' THEN 7.10 ELSE 1.0 END, 2)
FROM clean_statements
WHERE run_id = :run_id
GROUP BY statement_date, platform
ORDER BY statement_date, platform;
"""

SQL_AUDIT_DEDUPE = """
-- 只读校验：重复结算明细（同一 platform + order_no 出现多行）
SELECT platform, store, order_no, COUNT(*) AS lines,
       ROUND(SUM(net_settlement), 2) AS settled_total,
       ROUND(SUM(CASE WHEN dup_rank > 1 THEN net_settlement ELSE 0 END), 2) AS duplicate_extra
FROM clean_statements
WHERE run_id = :run_id
GROUP BY platform, store, order_no
HAVING COUNT(*) > 1
ORDER BY duplicate_extra DESC;
"""

# 页面 SQL 面板：sql = 后端 ETL 实际执行的语句；audit_sql = 点「运行」时现场执行的只读校验查询
SQL_SNIPPETS = [
    {"id": "dedupe", "title": "① 去重：ROW_NUMBER 窗口函数标记重复结算", "sql": SQL_DEDUPE.strip(),
     "audit_sql": SQL_AUDIT_DEDUPE.strip(), "audit_title": "重复结算明细（3 组多行，多结金额 = 第 2 行起的净结算）"},
    {"id": "reconcile", "title": "② 三方对账：CASE 判定差异类型（重复 / 退款 / 漏单 / 金额 / 回款）", "sql": SQL_RECONCILE.strip(),
     "audit_sql": SQL_RECONCILE.strip(), "audit_title": "平台侧差异分类结果（命中 diff_type 即差异，共 15 行）"},
    {"id": "erp_only", "title": "③ 反连接：ERP 有单、平台账单无结算（LEFT JOIN … IS NULL）", "sql": SQL_ERP_ONLY.strip(),
     "audit_sql": SQL_ERP_ONLY.strip(), "audit_title": "ERP 有单 · 平台无结算（漏单）"},
    {"id": "metrics", "title": "④ 指标汇总：GMV / 净结算 / 毛利 / 差异 / 一致率", "sql": SQL_PLATFORM_METRICS.strip(),
     "audit_sql": SQL_PLATFORM_METRICS.strip(), "audit_title": "平台指标（CNY）"},
]
SQL_AUDIT = {s["id"]: {"title": s["audit_title"], "sql": s["audit_sql"]} for s in SQL_SNIPPETS}


def _jsonable(v):
    if isinstance(v, float):
        return round(v, 4)
    return v


def run_sql_audit(key: str, run_id: str) -> dict:
    """在 SQLite 里现场执行只读校验查询并返回结果表。"""
    item = SQL_AUDIT.get(key)
    if item is None:
        raise KeyError(key)
    conn = db.get_conn()
    try:
        t0 = time.perf_counter()
        cur = conn.execute(item["sql"], {"run_id": run_id})
        columns = [c[0] for c in cur.description]
        rows = [[_jsonable(v) for v in r] for r in cur.fetchall()]
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
    finally:
        conn.close()
    return {"id": key, "title": item["title"], "columns": columns, "rows": rows,
            "row_count": len(rows), "elapsed_ms": elapsed_ms}

# ---------------------------------------------------------------------------
# 解析工具
# ---------------------------------------------------------------------------


def parse_money(value) -> Decimal | None:
    """去 ¥/$/千分位/空格/币种后缀 → Decimal 四舍五入到分；空值或 '-' 返回 None。"""
    if value is None:
        return None
    s = str(value).strip()
    if s in ("", "-", "--", "—", "N/A", "n/a", "null", "None"):
        return None
    s = s.replace("US$", "").replace("usd", "").replace("USD", "")
    s = s.replace("¥", "").replace("￥", "").replace("$", "").replace(",", "").replace(" ", "")
    try:
        return Decimal(s).quantize(CENT, rounding=ROUND_HALF_UP)
    except InvalidOperation:
        return None


def parse_date(value) -> str | None:
    s = str(value or "").strip()
    if not s:
        return None
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def normalize_currency(raw) -> str | None:
    s = str(raw or "").strip()
    if not s:
        return None
    return CURRENCY_ALIASES.get(s) or CURRENCY_ALIASES.get(s.upper())


def normalize_store(raw) -> str | None:
    """店铺名归一：账单 / ERP 里的中文店铺名 → 店铺码（未知店铺返回 None）。"""
    name = str(raw or "").strip()
    if not name:
        return None
    return seed.STORE_NAME_TO_CODE.get(name)


def _d(value) -> Decimal | None:
    if value is None:
        return None
    return Decimal(str(round(float(value), 2)))


# ---------------------------------------------------------------------------
# ETL 步骤
# ---------------------------------------------------------------------------


def _extract(conn, run_id: str) -> dict:
    rows = 0
    for platform, fname in STATEMENT_FILES:
        path = db.raw_dir() / fname
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            for row_no, row in enumerate(reader, start=2):
                raw = {k: ("" if v is None else v) for k, v in row.items() if k}
                conn.execute(
                    """INSERT INTO raw_statement (run_id, platform, source_file, row_no, order_no, store, statement_date,
                           sku, qty, gross_amount, commission, promo_fee, refund_amount, currency, raw_json)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (run_id, platform, fname, row_no, raw.get("order_no"), raw.get("store"), raw.get("statement_date"),
                     raw.get("sku"), raw.get("qty"), raw.get("gross_amount"), raw.get("commission"),
                     raw.get("promo_fee"), raw.get("refund_amount"), raw.get("currency"),
                     json.dumps(raw, ensure_ascii=False)),
                )
                rows += 1
    return {"rows": rows}


def _clean(conn, run_id: str) -> dict:
    raw_rows = conn.execute(
        "SELECT * FROM raw_statement WHERE run_id = ? ORDER BY source_file, row_no", (run_id,)
    ).fetchall()
    conn.execute("DROP TABLE IF EXISTS temp.stg_clean")
    conn.execute(
        """CREATE TEMP TABLE stg_clean (
            platform TEXT, store TEXT, order_no TEXT, statement_date TEXT, sku TEXT, qty INTEGER,
            gross_amount REAL, commission REAL, promo_fee REAL, refund_amount REAL,
            net_settlement REAL, currency TEXT, row_no INTEGER)"""
    )
    valid: list[tuple] = []
    rejects: list[tuple] = []

    for r in raw_rows:
        reason = None
        order_no = str(r["order_no"] or "").strip().upper()
        gross = parse_money(r["gross_amount"])
        qty_s = str(r["qty"] or "").strip()
        try:
            qty = int(float(qty_s)) if qty_s not in ("", "-") else None
        except ValueError:
            qty = None

        if not order_no:
            reason = "订单号为空"
        elif gross is None:
            reason = f"成交金额缺失或非法（{str(r['gross_amount']).strip() or '空'}）"
        elif qty is None or qty <= 0:
            reason = f"qty 必须为正整数（实际为 {qty_s or '空'}）"

        fees: dict[str, Decimal] = {}
        if reason is None:
            for label, key in (("佣金", "commission"), ("推广费", "promo_fee"), ("退款", "refund_amount")):
                s = str(r[key] or "").strip()
                if s in ("", "-", "--"):
                    fees[key] = Decimal("0.00")
                    continue
                v = parse_money(s)
                if v is None:
                    reason = f"{label}无法解析（{s}）"
                    break
                fees[key] = v

        date_iso = None
        if reason is None:
            date_iso = parse_date(r["statement_date"])
            if date_iso is None:
                reason = f"结算日期无法解析（{str(r['statement_date']).strip()}）"

        currency = None
        if reason is None:
            currency = normalize_currency(r["currency"])
            if currency is None:
                reason = f"币种无法识别（{str(r['currency']).strip()}）"

        sku = str(r["sku"] or "").strip()
        if reason is None and not sku:
            reason = "SKU 为空"

        store = None
        if reason is None:
            store = normalize_store(r["store"])
            if store is None:
                reason = f"店铺无法识别（{str(r['store'] or '').strip() or '空'}）"

        if reason is not None:
            rejects.append((run_id, r["source_file"], r["row_no"], reason, r["raw_json"]))
            continue

        net = (gross - fees["commission"] - fees["promo_fee"] - fees["refund_amount"]).quantize(CENT)
        valid.append((
            r["platform"], store, order_no, date_iso, sku, qty, float(gross), float(fees["commission"]),
            float(fees["promo_fee"]), float(fees["refund_amount"]), float(net), currency, r["row_no"],
        ))

    conn.executemany(
        "INSERT INTO raw_rejects (run_id, source_file, row_no, reason, raw_json) VALUES (?,?,?,?,?)", rejects
    )
    conn.executemany(
        """INSERT INTO temp.stg_clean (platform, store, order_no, statement_date, sku, qty, gross_amount, commission,
               promo_fee, refund_amount, net_settlement, currency, row_no)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        valid,
    )
    # 去重在 SQLite 里用窗口函数完成（见 SQL_DEDUPE）
    conn.execute(SQL_DEDUPE, {"run_id": run_id})
    clean_rows = conn.execute("SELECT COUNT(*) FROM clean_statements WHERE run_id = ?", (run_id,)).fetchone()[0]
    dup_rows = conn.execute(
        "SELECT COUNT(*) FROM clean_statements WHERE run_id = ? AND dup_rank > 1", (run_id,)
    ).fetchone()[0]
    conn.execute("DROP TABLE IF EXISTS temp.stg_clean")
    return {"clean_rows": clean_rows, "rejected_rows": len(rejects), "dup_rows": dup_rows}


def _load(conn) -> dict:
    conn.execute("DELETE FROM erp_orders")
    conn.execute("DELETE FROM bank_settlements")

    erp_rows = 0
    with open(db.raw_dir() / "erp_orders.csv", "r", encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            sale = parse_money(row.get("sale_amount")) or Decimal("0.00")
            cost = parse_money(row.get("cost_amount")) or Decimal("0.00")
            ship = parse_money(row.get("shipping_cost")) or Decimal("0.00")
            conn.execute(
                """INSERT OR REPLACE INTO erp_orders (order_no, platform, store, sku, qty, sale_amount, cost_amount,
                       shipping_cost, order_status, order_time, currency) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (str(row["order_no"]).strip().upper(), str(row["platform"]).strip().lower(),
                 normalize_store(row.get("store")) or "", str(row["sku"]).strip(), int(float(row["qty"])),
                 float(sale), float(cost), float(ship),
                 str(row["order_status"]).strip().upper(), str(row["order_time"]).strip(),
                 normalize_currency(row.get("currency")) or "CNY"),
            )
            erp_rows += 1

    bank_rows = 0
    with open(db.raw_dir() / "bank_settlements.csv", "r", encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            received = parse_money(row.get("received_amount")) or Decimal("0.00")
            conn.execute(
                "INSERT INTO bank_settlements (payout_date, order_no, received_amount, currency, channel) VALUES (?,?,?,?,?)",
                (parse_date(row.get("payout_date")), str(row["order_no"]).strip().upper(), float(received),
                 normalize_currency(row.get("currency")) or "CNY", str(row.get("channel") or "").strip()),
            )
            bank_rows += 1
    return {"erp_rows": erp_rows, "bank_rows": bank_rows}


def _reconcile(conn, run_id: str) -> dict:
    diffs: list[dict] = []

    # ① 平台侧差异：SQL 分类，Python 记账/描述
    for r in conn.execute(SQL_RECONCILE, {"run_id": run_id}).fetchall():
        t = r["diff_type"]
        cur = r["currency"]
        fx = FX.get(cur, Decimal("1"))
        net = _d(r["net_settlement"])
        gross = _d(r["gross_amount"])
        dup_net = _d(r["dup_net"])
        erp_sale = _d(r["erp_sale"])
        recv = _d(r["received_amount"])

        if t == "DUPLICATE_SETTLEMENT":
            diff = dup_net
            stmt_amt = net + dup_net
            erp_amt = erp_sale
            detail = f"同一订单在账单中出现 {int(r['dup_extra']) + 1} 次，多结算 {diff:.2f} {cur}"
        elif t == "REFUND_STILL_SETTLED":
            diff = net
            stmt_amt = net
            erp_amt = erp_sale
            detail = f"ERP 状态为 REFUNDED，但平台账单仍按净额 {net:.2f} {cur} 结算"
        elif t == "MISSING_IN_ERP":
            diff = net
            stmt_amt = net
            erp_amt = None
            detail = f"平台已结算 {net:.2f} {cur}，ERP 中无此订单" + (f"（银行已回款 {recv:.2f}）" if recv is not None else "")
        elif t == "AMOUNT_MISMATCH":
            diff = (gross - erp_sale).quantize(CENT)
            stmt_amt = gross
            erp_amt = erp_sale
            detail = f"平台成交额 {gross:.2f} 与 ERP 销售额 {erp_sale:.2f} 不一致，相差 {diff:+.2f} {cur}"
        elif t == "MISSING_PAYOUT":
            diff = net
            stmt_amt = net
            erp_amt = erp_sale
            detail = f"平台已结算 {net:.2f} {cur}，银行流水中无对应回款"
        elif t == "PAYOUT_MISMATCH":
            diff = (net - recv).quantize(CENT) if recv is not None else net
            stmt_amt = net
            erp_amt = erp_sale
            detail = f"银行回款 {recv:.2f} 少于平台净结算 {net:.2f}，差额 {diff:.2f} {cur}"
        else:
            continue

        diffs.append({
            "order_no": r["order_no"], "platform": r["platform"], "store": r["store"], "diff_type": t, "currency": cur,
            "statement_amount": float(stmt_amt) if stmt_amt is not None else None,
            "erp_amount": float(erp_amt) if erp_amt is not None else None,
            "received_amount": float(recv) if recv is not None else None,
            "diff_amount": float(diff),
            "diff_amount_cny": float((diff * fx).quantize(CENT)),
            "detail": detail,
        })

    # ② ERP 侧差异：反连接找 ERP 有单、平台无结算
    for r in conn.execute(SQL_ERP_ONLY, {"run_id": run_id}).fetchall():
        cur = r["currency"]
        fx = FX.get(cur, Decimal("1"))
        amt = _d(r["sale_amount"])
        diffs.append({
            "order_no": r["order_no"], "platform": r["platform"], "store": r["store"], "diff_type": "ERP_ONLY", "currency": cur,
            "statement_amount": None, "erp_amount": float(amt), "received_amount": None,
            "diff_amount": float(amt), "diff_amount_cny": float((amt * fx).quantize(CENT)),
            "detail": f"ERP 有已结算订单 {amt:.2f} {cur}，平台账单中无结算记录",
        })

    # DWS/ADS 是「最新 run 的快照」：先清空再写入，重复点「重新抽取」不会叠加旧差异
    conn.execute("DELETE FROM recon_diffs")
    conn.executemany(
        """INSERT INTO recon_diffs (run_id, order_no, platform, store, diff_type, currency, statement_amount,
               erp_amount, received_amount, diff_amount, diff_amount_cny, detail)
           VALUES (:run_id, :order_no, :platform, :store, :diff_type, :currency, :statement_amount,
               :erp_amount, :received_amount, :diff_amount, :diff_amount_cny, :detail)""",
        [dict(d, run_id=run_id) for d in diffs],
    )

    # ③ 指标：快照表全量替换
    conn.execute("DELETE FROM platform_metrics")
    p_rows = conn.execute(SQL_PLATFORM_METRICS, {"run_id": run_id}).fetchall()
    conn.executemany(
        """INSERT INTO platform_metrics (run_id, platform, orders, gmv, commission, promo_fee, refund_amount,
               net_settlement, cost_amount, gross_profit, gross_margin, diff_count, diff_amount_cny, match_rate)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(run_id, r["platform"], r["orders"], r["gmv"], r["commission"], r["promo_fee"], r["refund_amount"],
          r["net_settlement"], r["cost_amount"], r["gross_profit"], r["gross_margin"], r["diff_count"],
          r["diff_amount_cny"], r["match_rate"]) for r in p_rows],
    )
    conn.execute("DELETE FROM daily_metrics")
    conn.execute(SQL_DAILY, {"run_id": run_id})

    total = conn.execute(
        "SELECT COUNT(*), COALESCE(SUM(diff_amount_cny), 0) FROM recon_diffs WHERE run_id = ?", (run_id,)
    ).fetchone()
    return {"diff_count": int(total[0]), "diff_amount_cny": round(float(total[1]), 2)}


def _step(steps: list, key: str, label: str, rows: int, t_start: float, extra: str | None = None) -> None:
    ms = int((time.perf_counter() - t_start) * 1000)
    item = {"step": key, "label": label, "rows": int(rows), "duration_ms": ms, "status": "ok"}
    if extra:
        item["extra"] = extra
    steps.append(item)


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def run_etl(trigger: str = "manual") -> dict:
    """执行一次全链路 ETL，返回本次运行摘要；失败会记录 status=failed 并抛出。"""
    with ETL_LOCK:
        seed.ensure_raw()
        conn = db.get_conn()
        try:
            run_id = uuid.uuid4().hex[:12]
            seq = int(conn.execute("SELECT COALESCE(MAX(seq), 0) FROM etl_runs").fetchone()[0]) + 1
            conn.execute(
                """INSERT INTO etl_runs (run_id, seq, "trigger", status, started_at) VALUES (?,?,?,?,?)""",
                (run_id, seq, trigger, "running", _now()),
            )
            conn.commit()
            steps: list[dict] = []
            t_all = time.perf_counter()
            try:
                t = time.perf_counter()
                ex = _extract(conn, run_id)
                _step(steps, "extract", "抽取 ODS 原始行", ex["rows"], t)

                t = time.perf_counter()
                cl = _clean(conn, run_id)
                _step(steps, "clean", "清洗 · 校验 · 窗口函数去重", cl["clean_rows"], t,
                      extra=f"拒收 {cl['rejected_rows']} · 重复 {cl['dup_rows']}")

                t = time.perf_counter()
                ld = _load(conn)
                _step(steps, "load", "加载 ERP 订单 / 银行回款", ld["erp_rows"] + ld["bank_rows"], t,
                      extra=f"ERP {ld['erp_rows']} + 回款 {ld['bank_rows']}")

                t = time.perf_counter()
                rc = _reconcile(conn, run_id)
                _step(steps, "reconcile", "三方对账 · 指标汇总", rc["diff_count"], t)

                t = time.perf_counter()
                ai_res = ai.apply_rule_attribution(conn, run_id)
                _step(steps, "attribute", "差异归因（规则引擎占位）", rc["diff_count"], t)

                duration_ms = int((time.perf_counter() - t_all) * 1000)
                agg = conn.execute(
                    "SELECT COALESCE(SUM(gmv),0) AS gmv, COALESCE(SUM(net_settlement),0) AS net, "
                    "COALESCE(SUM(orders),0) AS orders FROM platform_metrics WHERE run_id = ?", (run_id,)
                ).fetchone()
                orders_total = int(agg["orders"])
                stmt_diff_orders = conn.execute(
                    "SELECT COUNT(*) FROM recon_diffs WHERE run_id = ? AND diff_type <> 'ERP_ONLY'", (run_id,)
                ).fetchone()[0]
                matched = orders_total - int(stmt_diff_orders)

                conn.execute(
                    """UPDATE etl_runs SET status='success', finished_at=?, duration_ms=?, raw_rows=?, clean_rows=?,
                           rejected_rows=?, dup_rows=?, matched_orders=?, diff_count=?, diff_amount_cny=?,
                           gmv=?, net_settlement=?, steps_json=? WHERE run_id=?""",
                    (_now(), duration_ms, ex["rows"], cl["clean_rows"], cl["rejected_rows"], cl["dup_rows"],
                     matched, rc["diff_count"], rc["diff_amount_cny"], round(float(agg["gmv"]), 2),
                     round(float(agg["net"]), 2), json.dumps(steps, ensure_ascii=False), run_id),
                )
                conn.commit()
                return {
                    "run_id": run_id, "seq": seq, "trigger": trigger, "status": "success",
                    "duration_ms": duration_ms, "raw_rows": ex["rows"], "clean_rows": cl["clean_rows"],
                    "rejected_rows": cl["rejected_rows"], "dup_rows": cl["dup_rows"], "orders": orders_total,
                    "matched_orders": matched, "diff_count": rc["diff_count"],
                    "diff_amount_cny": rc["diff_amount_cny"], "gmv": round(float(agg["gmv"]), 2),
                    "net_settlement": round(float(agg["net"]), 2), "ai": ai_res, "steps": steps,
                }
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                conn.execute(
                    "UPDATE etl_runs SET status='failed', finished_at=?, error=? WHERE run_id=?",
                    (_now(), f"{type(exc).__name__}: {exc}", run_id),
                )
                conn.commit()
                raise
        finally:
            conn.close()


if __name__ == "__main__":
    db.init_db()
    print(json.dumps(run_etl("cli"), ensure_ascii=False, indent=2))
