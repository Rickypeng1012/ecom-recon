"""FastAPI 入口：看板页面 + JSON API + n8n Webhook + CSV 导出 + /docs。"""
from __future__ import annotations

import csv
import io
import json
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import ai, assistant, db, etl, importer, rbac, seed

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
INDEX_FILE = STATIC_DIR / "index.html"

AI_LOCK = threading.Lock()

PLATFORM_LABELS = {"tmall": "天猫", "douyin": "抖音", "amazon": "亚马逊"}
DIFF_TYPE_LABELS = {
    "DUPLICATE_SETTLEMENT": "重复结算",
    "REFUND_STILL_SETTLED": "已退款仍结算",
    "MISSING_IN_ERP": "平台有·ERP无单",
    "AMOUNT_MISMATCH": "销售金额不符",
    "MISSING_PAYOUT": "平台已结·回款未到",
    "PAYOUT_MISMATCH": "回款金额不符",
    "ERP_ONLY": "ERP有单·平台无结算",
}


@asynccontextmanager
async def lifespan(_: FastAPI):
    """冷启动：建表；若无历史运行则自动 seed + 跑一次 ETL（规则归因占位，不阻塞等待大模型）。"""
    db.init_db()
    conn = db.get_conn()
    try:
        has_run = conn.execute("SELECT COUNT(*) FROM etl_runs").fetchone()[0] > 0
    finally:
        conn.close()
    if not has_run:
        seed.ensure_raw()
        etl.run_etl(trigger="startup")
    yield


app = FastAPI(
    title="电商多平台核算与对账台 · Ecom Recon",
    description="天猫 / 抖音 / 亚马逊 账单 × ERP 订单 × 银行回款 三方对账：ODS→DWD→DWS→ADS + LLM 差异归因 + n8n Webhook。",
    version="1.0.0",
    lifespan=lifespan,
)

if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

REVIEW_LABELS = {"open": "待处理", "processing": "处理中", "confirmed": "已确认", "ignored": "已忽略"}


# ---------------------------------------------------------------------------
# 查询辅助
# ---------------------------------------------------------------------------


def _latest_run(conn) -> dict | None:
    r = conn.execute("SELECT * FROM etl_runs ORDER BY seq DESC LIMIT 1").fetchone()
    return dict(r) if r is not None else None


def _latest_run_id() -> str | None:
    conn = db.get_conn()
    try:
        r = conn.execute("SELECT run_id FROM etl_runs ORDER BY seq DESC LIMIT 1").fetchone()
        return r["run_id"] if r is not None else None
    finally:
        conn.close()


def _run_dict(run) -> dict:
    d = dict(run)
    try:
        d["steps"] = json.loads(d.get("steps_json") or "[]")
    except json.JSONDecodeError:
        d["steps"] = []
    return d


def _build_overview() -> dict:
    conn = db.get_conn()
    try:
        run = _latest_run(conn)
        if run is None:
            return {"empty": True}
        rid = run["run_id"]

        platforms = [dict(r) for r in conn.execute(
            """SELECT * FROM platform_metrics WHERE run_id = ?
               ORDER BY CASE platform WHEN 'tmall' THEN 1 WHEN 'douyin' THEN 2 ELSE 3 END""", (rid,)
        )]
        for p in platforms:
            p["label"] = PLATFORM_LABELS.get(p["platform"], p["platform"])

        daily = [dict(r) for r in conn.execute(
            """SELECT date, SUM(orders) AS orders, ROUND(SUM(gmv), 2) AS gmv,
                      ROUND(SUM(net_settlement), 2) AS net_settlement
               FROM daily_metrics WHERE run_id = ? GROUP BY date ORDER BY date""", (rid,)
        )]
        diff_types = [dict(r) for r in conn.execute(
            """SELECT diff_type, COUNT(*) AS count, ROUND(SUM(diff_amount_cny), 2) AS amount_cny
               FROM recon_diffs WHERE run_id = ? GROUP BY diff_type ORDER BY amount_cny DESC""", (rid,)
        )]
        rejects = [dict(r) for r in conn.execute(
            "SELECT source_file, row_no, reason, raw_json FROM raw_rejects WHERE run_id = ? ORDER BY source_file, row_no",
            (rid,),
        )]
        date_range = conn.execute(
            "SELECT MIN(statement_date) AS min_date, MAX(statement_date) AS max_date FROM clean_statements WHERE run_id = ?",
            (rid,),
        ).fetchone()

        # 近 6 日 vs 前 6 日环比（GMV / 订单量）
        d_sorted = sorted(daily, key=lambda x: x["date"])
        last6, prev6 = d_sorted[-6:], d_sorted[-12:-6]
        gmv_last, gmv_prev = sum(x["gmv"] for x in last6), sum(x["gmv"] for x in prev6)
        orders_last, orders_prev = sum(x["orders"] for x in last6), sum(x["orders"] for x in prev6)
        wow = {
            "gmv": round((gmv_last - gmv_prev) / gmv_prev, 4) if gmv_prev else None,
            "orders": round((orders_last - orders_prev) / orders_prev, 4) if orders_prev else None,
            "last6_gmv": round(gmv_last, 2), "prev6_gmv": round(gmv_prev, 2),
        }

        # 店铺维度（3 平台 5 店）
        diff_by_store = {r["store"]: (r["n"], r["amt"]) for r in conn.execute(
            "SELECT store, COUNT(*) AS n, ROUND(SUM(diff_amount_cny), 2) AS amt FROM recon_diffs WHERE run_id = ? GROUP BY store", (rid,)
        )}
        stores = []
        for r in conn.execute(
            """SELECT store, platform, COUNT(DISTINCT order_no) AS orders,
                      ROUND(SUM(CASE WHEN dup_rank = 1 THEN gross_amount ELSE 0 END)
                            * CASE MAX(currency) WHEN 'USD' THEN 7.10 ELSE 1.0 END, 2) AS gmv,
                      ROUND(SUM(CASE WHEN dup_rank = 1 THEN net_settlement ELSE 0 END)
                            * CASE MAX(currency) WHEN 'USD' THEN 7.10 ELSE 1.0 END, 2) AS net_settlement
               FROM clean_statements WHERE run_id = ? GROUP BY store, platform ORDER BY gmv DESC""", (rid,)
        ):
            s = dict(r)
            dn, damt = diff_by_store.get(s["store"], (0, 0.0))
            s["label"] = seed.STORE_NAMES.get(s["store"], s["store"] or "—")
            s["platform_label"] = PLATFORM_LABELS.get(s["platform"], s["platform"])
            s["diff_count"] = int(dn)
            s["diff_amount_cny"] = float(damt or 0)
            stores.append(s)

        review_map = {r["review_status"]: r["n"] for r in conn.execute(
            "SELECT COALESCE(review_status, 'open') AS review_status, COUNT(*) AS n FROM recon_diffs WHERE run_id = ? GROUP BY 1",
            (rid,),
        )}
        need_human = conn.execute(
            "SELECT COUNT(*) FROM recon_diffs WHERE run_id = ? AND ai_need_human = 1", (rid,)
        ).fetchone()[0]

        gmv = round(sum(p["gmv"] for p in platforms), 2)
        net = round(sum(p["net_settlement"] for p in platforms), 2)
        profit = round(sum(p["gross_profit"] for p in platforms), 2)
        orders = int(sum(p["orders"] for p in platforms))
        kpi = {
            "gmv": gmv,
            "net_settlement": net,
            "gross_profit": profit,
            "gross_margin": round(profit / net, 4) if net else 0,
            "diff_count": run["diff_count"],
            "diff_amount_cny": run["diff_amount_cny"],
            "gmv_wow": wow["gmv"],
            "orders_wow": wow["orders"],
            "matched_orders": run["matched_orders"],
            "orders": orders,
            "match_rate": round(run["matched_orders"] / orders, 4) if orders else 0,
            "raw_rows": run["raw_rows"],
            "clean_rows": run["clean_rows"],
            "rejected_rows": run["rejected_rows"],
            "dup_rows": run["dup_rows"],
            "need_human": int(need_human),
            "review_open": int(review_map.get("open", 0)),
            "review_processing": int(review_map.get("processing", 0)),
            "review_confirmed": int(review_map.get("confirmed", 0)),
            "review_ignored": int(review_map.get("ignored", 0)),
        }

        last_ai = conn.execute(
            "SELECT * FROM ai_runs WHERE run_id = ? ORDER BY id DESC LIMIT 1", (rid,)
        ).fetchone()
        mode_map = {r["ai_mode"]: r["n"] for r in conn.execute(
            "SELECT ai_mode, COUNT(*) AS n FROM recon_diffs WHERE run_id = ? GROUP BY ai_mode", (rid,)
        )}
        cfg = ai.llm_config()
        ai_info = {
            "available": bool(cfg["key"]),
            "model_configured": cfg["model"],
            "mode": last_ai["mode"] if last_ai else "rule",
            "model": last_ai["model"] if last_ai else ai.RULE_ENGINE_MODEL,
            "attempts": last_ai["attempts"] if last_ai else 0,
            "latency_ms": last_ai["latency_ms"] if last_ai else 0,
            "ok": bool(last_ai["ok"]) if last_ai else True,
            "error": last_ai["error"] if last_ai else None,
            "updated_at": last_ai["created_at"] if last_ai else None,
            "llm_rows": mode_map.get("llm", 0),
            "rule_rows": mode_map.get("rule", 0),
        }

        return {
            "empty": False,
            "kpi": kpi,
            "platforms": platforms,
            "daily": daily,
            "diff_types": diff_types,
            "rejects": rejects,
            "stores": stores,
            "wow": wow,
            "promo_date": "2026-12-12",
            "date_range": {"min_date": date_range["min_date"], "max_date": date_range["max_date"]},
            "latest_run": _run_dict(run),
            "ai": ai_info,
            "fx": db.FX,
            "seed": seed.SEED,
        }
    finally:
        conn.close()


PERIODS = (
    ("H1", "2026-12-01", "2026-12-15", "JS20261215", "2026-12-01 ~ 2026-12-15", "上半月"),
    ("H2", "2026-12-16", "2026-12-31", "JS20261231", "2026-12-16 ~ 2026-12-31", "下半月"),
)


def _build_statements() -> dict:
    """结算单：按「平台 × 店铺 × 半月结算周期」汇总 应结 / 已回款 / 未回款 / 差异 / 状态。"""
    conn = db.get_conn()
    try:
        run = _latest_run(conn)
        if run is None:
            return {"empty": True, "rows": [], "summary": {}}
        rid = run["run_id"]
        clean = db.rows(conn, """SELECT platform, store, order_no, statement_date, dup_rank, gross_amount,
                                        net_settlement, currency FROM clean_statements WHERE run_id = ?""", (rid,))
        bank = {r["order_no"]: r["received"] for r in conn.execute(
            "SELECT order_no, SUM(received_amount) AS received FROM bank_settlements GROUP BY order_no")}
        diffs = {r["order_no"]: dict(r) for r in conn.execute(
            "SELECT order_no, diff_type, diff_amount_cny FROM recon_diffs WHERE run_id = ?", (rid,))}
    finally:
        conn.close()

    agg: dict = {}
    for c in clean:
        if c["dup_rank"] != 1:
            continue
        half = "H1" if c["statement_date"] <= "2026-12-15" else "H2"
        key = (half, c["platform"], c["store"] or "")
        fx = db.FX.get(c["currency"], 1.0)
        a = agg.setdefault(key, {"orders": 0, "gmv": 0.0, "net": 0.0, "received": 0.0, "diff_count": 0, "diff_cny": 0.0})
        a["orders"] += 1
        a["gmv"] += c["gross_amount"] * fx
        a["net"] += c["net_settlement"] * fx
        a["received"] += max(0.0, float(bank.get(c["order_no"]) or 0.0)) * fx
        d = diffs.get(c["order_no"])
        if d:
            a["diff_count"] += 1
            a["diff_cny"] += d["diff_amount_cny"]

    rows = []
    for half, start, end, no_prefix, period_label, _half_label in PERIODS:
        for (h, platform, store), a in sorted(agg.items()):
            if h != half:
                continue
            net = round(a["net"], 2)
            received = round(min(a["received"], net) if net > 0 else a["received"], 2)
            unpaid = round(max(net - received, 0.0), 2)
            short = seed.STORE_SHORTS.get(store, "XXX")
            if unpaid > 0.005:
                status, tone = "待回款", "danger"
            elif a["diff_count"] > 0:
                status, tone = "有差异", "warn"
            else:
                status, tone = "已结清", "ok"
            rows.append({
                "no": f"{no_prefix}{short}01", "half": half, "period_start": start, "period_end": end,
                "period_label": period_label, "platform": platform,
                "platform_label": PLATFORM_LABELS.get(platform, platform),
                "store": store, "store_label": seed.STORE_NAMES.get(store, store),
                "orders": a["orders"], "gmv_cny": round(a["gmv"], 2), "net_cny": net,
                "received_cny": received, "unpaid_cny": unpaid,
                "diff_count": a["diff_count"], "diff_cny": round(a["diff_cny"], 2),
                "status": status, "status_label": status, "status_tone": tone,
            })
    rows.sort(key=lambda r: (r["half"], r["platform"], r["store"]))
    summary = {
        "statements": len(rows),
        "net_cny": round(sum(r["net_cny"] for r in rows), 2),
        "received_cny": round(sum(r["received_cny"] for r in rows), 2),
        "unpaid_cny": round(sum(r["unpaid_cny"] for r in rows), 2),
        "diff_cny": round(sum(r["diff_cny"] for r in rows), 2),
        "store_count": len({r["store"] for r in rows}),
        "risk_count": sum(1 for r in rows if r["status_tone"] != "ok"),
    }
    return {"rows": rows, "summary": summary, "run_id": rid}


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _page(name: str) -> FileResponse:
    path = STATIC_DIR / name
    if not path.exists():
        raise HTTPException(status_code=404, detail=f"{name} 不存在")
    return FileResponse(path, media_type="text/html; charset=utf-8")


@app.get("/", include_in_schema=False)
def page_dashboard():
    return _page("index.html")


@app.get("/recon", include_in_schema=False)
def page_recon():
    return _page("recon.html")


@app.get("/statements", include_in_schema=False)
def page_statements():
    return _page("statements.html")


@app.get("/orders/{order_no}", include_in_schema=False)
def page_order(order_no: str):
    return _page("order.html")


@app.get("/data", include_in_schema=False)
def page_data():
    return _page("data.html")


@app.get("/assistant", include_in_schema=False)
def page_assistant():
    return _page("assistant.html")


@app.get("/audit", include_in_schema=False)
def page_audit():
    return _page("audit.html")


@app.get("/qr", include_in_schema=False, response_class=HTMLResponse)
def page_qr(request: Request, url: str | None = Query(default=None, description="可选：覆盖二维码内容")):
    """扫码打开：把当前部署地址生成二维码（平板演示时给面试官的电脑/手机扫）。

    服务端用 segno 内联生成 SVG，不依赖任何 CDN。
    """
    import segno

    target = (url or "").strip()
    if not target:
        target = str(request.base_url).rstrip("/") + "/"
        proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip()
        if proto in ("http", "https") and target.startswith("http://"):
            target = proto + "://" + target[len("http://"):]
    if not target.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="url 必须是 http/https 地址")
    svg = segno.make(target, error="m").svg_inline(scale=7, dark="#0f172a", light="#ffffff", border=2, omitsize=True)
    safe = target.replace("&", "&amp;").replace("<", "&lt;").replace('"', "&quot;")
    safe_js = json.dumps(target)
    html = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>扫码打开 · 星城影像 Ecom Recon</title>
<style>
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(1200px 600px at 10% -10%,#e0e7ff 0%,transparent 55%),radial-gradient(900px 500px at 100% 110%,#ede9fe 0%,transparent 55%),#f6f8fc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#0f172a;padding:24px}}
.card{{background:#fff;border:1px solid #e6ebf3;border-radius:24px;box-shadow:0 40px 90px -40px rgba(15,23,42,.35);padding:30px 32px 26px;max-width:520px;width:100%;text-align:center}}
.brand{{display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:6px}}
.logo{{width:38px;height:38px;border-radius:11px;background:linear-gradient(135deg,#2563eb,#4f46e5 55%,#7c3aed);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;box-shadow:0 10px 22px -10px rgba(79,70,229,.7)}}
.brand b{{font-size:17px;letter-spacing:.2px}}
.sub{{font-size:12.5px;color:#64748b;margin:0 0 18px}}
.qr{{display:inline-block;padding:14px;border-radius:20px;border:1px solid #e6ebf3;background:#fff;box-shadow:0 18px 40px -26px rgba(15,23,42,.45)}}
.qr svg{{display:block;width:min(300px,64vw);height:auto}}
.link{{margin:16px 0 0;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;color:#334155;word-break:break-all;background:#f8fafc;border:1px solid #e6ebf3;border-radius:12px;padding:10px 12px}}
.hint{{font-size:12px;color:#64748b;line-height:1.7;margin:14px 0 0}}
.row{{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:18px}}
.btn{{appearance:none;border:1px solid #e2e8f0;background:#fff;color:#1e293b;border-radius:11px;padding:9px 16px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;font-family:inherit}}
.btn.primary{{background:#2563eb;border-color:#2563eb;color:#fff;box-shadow:0 10px 22px -12px rgba(37,99,235,.8)}}
.foot{{font-size:11.5px;color:#94a3b8;margin-top:16px}}
</style></head><body>
<div class="card">
  <div class="brand"><span class="logo">星</span><b>星城影像 · Ecom Recon</b></div>
  <p class="sub">财务对账中台 · 扫一扫打开在线看板</p>
  <div class="qr">{svg}</div>
  <div class="link">{safe}</div>
  <div class="row">
    <a class="btn primary" href="/">进入看板 →</a>
    <button class="btn" id="copy">复制链接</button>
  </div>
  <p class="hint">平板演示时：用面试官的电脑或手机相机扫码，即可打开同一个在线看板；<br>也可以直接把这个链接发给对方。</p>
  <p class="foot">星城影像器材 · Ecom Recon · FastAPI + SQLite · 单容器部署</p>
</div>
<script>
  var url = {safe_js};
  var b = document.getElementById('copy');
  b.addEventListener('click', function () {{
    var done = function () {{ b.textContent = '已复制 ✓'; setTimeout(function () {{ b.textContent = '复制链接'; }}, 1600); }};
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () {{ prompt('复制链接：', url); }});
    else prompt('复制链接：', url);
  }});
</script>
</body></html>"""
    return HTMLResponse(html)


@app.get("/healthz", tags=["meta"])
def healthz():
    """Render 健康检查。"""
    conn = db.get_conn()
    try:
        conn.execute("SELECT 1").fetchone()
        runs = conn.execute("SELECT COUNT(*) FROM etl_runs").fetchone()[0]
    finally:
        conn.close()
    return {"status": "ok", "runs": runs, "ai_available": ai.llm_available()}


@app.get("/api/overview", tags=["dashboard"])
def api_overview():
    """KPI / 平台指标 / 每日趋势 / 差异分布 / 拒收明细 / 最近运行 / AI 状态。"""
    return _build_overview()


@app.get("/api/diffs", tags=["recon"])
def api_diffs(
    diff_type: str | None = Query(default=None, description="按差异类型过滤"),
    platform: str | None = Query(default=None, description="按平台过滤：tmall/douyin/amazon"),
    store: str | None = Query(default=None, description="按店铺过滤"),
):
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    sql = "SELECT * FROM recon_diffs WHERE run_id = ?"
    params: list = [rid]
    if diff_type:
        sql += " AND diff_type = ?"
        params.append(diff_type)
    if platform:
        sql += " AND platform = ?"
        params.append(platform)
    if store:
        sql += " AND store = ?"
        params.append(store)
    sql += " ORDER BY diff_amount_cny DESC, order_no"
    conn = db.get_conn()
    try:
        items = db.rows(conn, sql, tuple(params))
    finally:
        conn.close()
    return {"run_id": rid, "count": len(items), "items": items}


@app.get("/api/statements", tags=["recon"])
def api_statements():
    """结算单列表（平台 × 店铺 × 半月周期）：单号 / 应结 / 已回款 / 未回款 / 差异 / 状态。"""
    return _build_statements()


class ChatIn(BaseModel):
    messages: list[dict] = Field(min_length=1, max_length=40)


@app.post("/api/assistant/chat", tags=["ai"])
def api_assistant_chat(payload: ChatIn):
    """AI 对账助手：SSE 流式输出（data: {"delta": "..."}，结束 data: {"done": true, "mode": "llm|rule"}）。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    return StreamingResponse(
        assistant.stream_chat(rid, payload.messages),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/order/{order_no}", tags=["recon"])
def api_order(order_no: str):
    """订单 360°：差异 + ODS 原始行 + DWD 清洗行 + ERP 订单 + 银行回款（抽屉下钻用）。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    ono = order_no.strip().upper()
    conn = db.get_conn()
    try:
        diff = db.one(conn, "SELECT * FROM recon_diffs WHERE run_id = ? AND order_no = ?", (rid, ono))
        if diff is None:
            raise HTTPException(status_code=404, detail=f"当前 run 中没有订单 {ono} 的差异")
        payload = {
            "order_no": ono,
            "platform_label": PLATFORM_LABELS.get(diff["platform"], diff["platform"]),
            "store": diff["store"] or "",
            "store_label": seed.STORE_NAMES.get(diff["store"], diff["store"] or "—"),
            "diff_type_label": DIFF_TYPE_LABELS.get(diff["diff_type"], diff["diff_type"]),
            "diff": diff,
            "raw": db.rows(conn, """SELECT row_no, source_file, order_no, store, statement_date, sku, qty, gross_amount,
                                           commission, promo_fee, refund_amount, currency
                                    FROM raw_statement WHERE run_id = ? AND UPPER(TRIM(order_no)) = ? ORDER BY row_no""", (rid, ono)),
            "clean": db.rows(conn, """SELECT row_no, order_no, store, statement_date, sku, qty, gross_amount, commission,
                                             promo_fee, refund_amount, net_settlement, currency, is_duplicate, dup_rank
                                      FROM clean_statements WHERE run_id = ? AND order_no = ? ORDER BY dup_rank, row_no""", (rid, ono)),
            "erp": db.one(conn, "SELECT * FROM erp_orders WHERE order_no = ?", (ono,)),
            "banks": db.rows(conn, "SELECT payout_date, order_no, received_amount, currency, channel FROM bank_settlements WHERE order_no = ? ORDER BY payout_date", (ono,)),
            "events": db.rows(conn, """SELECT ts, role, actor, action, detail, from_state, to_state
                                       FROM audit_events WHERE target = ? ORDER BY id DESC LIMIT 20""", (ono,)),
        }
    finally:
        conn.close()
    return payload


class ReviewIn(BaseModel):
    status: Literal["open", "processing", "confirmed", "ignored"]
    note: str | None = Field(default=None, max_length=200)


@app.post("/api/diffs/{order_no}/review", tags=["recon"])
def api_review(order_no: str, payload: ReviewIn, x_role: str | None = Header(default=None, alias="X-Role")):
    """人工确认（按角色鉴权）：open / processing / confirmed / ignored；写审计事件（谁、从什么状态到什么状态）。"""
    role = rbac.normalize_role(x_role)
    perm = rbac.REVIEW_PERMS[payload.status]
    if not rbac.can(role, perm):
        raise HTTPException(status_code=403, detail=f"当前角色「{rbac.ROLES[role]['label']}」无权执行「{rbac.PERM_LABELS[perm]}」；请切换角色后重试")
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    ono = order_no.strip().upper()
    conn = db.get_conn()
    try:
        before = db.one(conn, "SELECT review_status FROM recon_diffs WHERE run_id = ? AND order_no = ?", (rid, ono))
        if before is None:
            raise HTTPException(status_code=404, detail=f"当前 run 中没有订单 {ono} 的差异")
        cur = conn.execute(
            "UPDATE recon_diffs SET review_status = ?, review_note = ?, reviewed_at = ? WHERE run_id = ? AND order_no = ?",
            (payload.status, payload.note, time.strftime("%Y-%m-%d %H:%M:%S"), rid, ono),
        )
        old = before["review_status"] or "open"
        rbac.audit(conn, role, "review." + payload.status, target=ono,
                   detail=(payload.note or ""),
                   from_state=old, to_state=payload.status)
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail=f"当前 run 中没有订单 {ono} 的差异")
        item = db.one(conn, "SELECT * FROM recon_diffs WHERE run_id = ? AND order_no = ?", (rid, ono))
    finally:
        conn.close()
    return {"ok": True, "item": item}


@app.get("/api/roles", tags=["rbac"])
def api_roles():
    """角色与权限矩阵（演示态：前端顶栏切换角色，请求头 X-Role 传递，服务端校验）。"""
    return rbac.roles_payload()


@app.get("/api/audit", tags=["rbac"])
def api_audit(limit: int = Query(default=60, ge=1, le=200), target: str | None = Query(default=None)):
    """操作审计日志（倒序）。"""
    conn = db.get_conn()
    try:
        if target:
            items = db.rows(conn, "SELECT * FROM audit_events WHERE target = ? ORDER BY id DESC LIMIT ?", (target.upper(), limit))
        else:
            items = db.rows(conn, "SELECT * FROM audit_events ORDER BY id DESC LIMIT ?", (limit,))
        total = conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0]
    finally:
        conn.close()
    return {"total": total, "count": len(items), "items": items}


@app.get("/api/explorer", tags=["etl"])
def api_explorer():
    """数据浏览：ODS 原始行（保留脏格式）/ DWD 清洗后 / 拒收行。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    conn = db.get_conn()
    try:
        raw = db.rows(conn, """SELECT platform, source_file, row_no, order_no, store, statement_date, sku, qty,
                                      gross_amount, commission, promo_fee, refund_amount, currency
                               FROM raw_statement WHERE run_id = ? ORDER BY platform, row_no""", (rid,))
        clean = db.rows(conn, """SELECT platform, store, row_no, order_no, statement_date, sku, qty, gross_amount, commission,
                                        promo_fee, refund_amount, net_settlement, currency, is_duplicate, dup_rank
                                 FROM clean_statements WHERE run_id = ? ORDER BY platform, dup_rank, row_no""", (rid,))
        rejects = db.rows(conn, "SELECT source_file, row_no, reason, raw_json FROM raw_rejects WHERE run_id = ? ORDER BY source_file, row_no", (rid,))
    finally:
        conn.close()
    return {
        "raw": raw, "clean": clean, "rejects": rejects,
        "counts": {"raw": len(raw), "clean": len(clean), "rejects": len(rejects),
                   "dup": sum(1 for r in clean if r["dup_rank"] > 1)},
        "has_backup": importer.has_backup(),
    }


@app.get("/api/runs", tags=["meta"])
def api_runs():
    """ETL 运行历史（含每步耗时 steps）。"""
    conn = db.get_conn()
    try:
        items = [_run_dict(r) for r in conn.execute("SELECT * FROM etl_runs ORDER BY seq DESC LIMIT 20")]
    finally:
        conn.close()
    return {"count": len(items), "items": items}


@app.post("/api/etl/run", tags=["etl"])
def api_etl_run(role: str = Depends(rbac.require("etl_run"))):
    """手动触发全链路 ETL（抽取→清洗→去重→对账→指标→规则归因占位）；按角色鉴权 + 写审计。"""
    db.init_db()
    summary = etl.run_etl(trigger="manual")
    conn = db.get_conn()
    try:
        rbac.audit(conn, role, "etl.run", target="run#" + str(summary["seq"]),
                   detail=f"原始 {summary['raw_rows']} → 清洗 {summary['clean_rows']} → 差异 {summary['diff_count']} 笔 · {summary['duration_ms']} ms")
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "run": summary}


@app.post("/api/ai/attribute", tags=["ai"])
def api_ai_attribute(role: str = Depends(rbac.require("ai_run"))):
    """对最近一次 run 的差异做归因：有 Key 走大模型，失败/无 Key 自动降级规则引擎。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    with AI_LOCK:
        conn = db.get_conn()
        try:
            res = ai.attribute_run(conn, rid)
            rbac.audit(conn, role, "ai.attribute", target="run",
                       detail=f"mode={res['mode']} · {res['updated']}/{res['diffs']} 条 · {res.get('latency_ms', 0)} ms")
            conn.commit()
        finally:
            conn.close()
    return {"ok": True, "run_id": rid, "ai": res}


class WebhookIn(BaseModel):
    event: str = "etl.run"
    source: str = "n8n"


@app.post("/api/webhook/n8n", tags=["automation"])
def api_webhook(payload: WebhookIn):
    """n8n / 自动化平台入口：event=etl.run 跑全链路（有 Key 时顺带做 LLM 归因）；event=ai.attribute 只重跑归因。"""
    event = (payload.event or "etl.run").strip()
    if event == "etl.run":
        run = etl.run_etl(trigger="n8n")
        ai_res = None
        if ai.llm_available():
            with AI_LOCK:
                conn = db.get_conn()
                try:
                    ai_res = ai.attribute_run(conn, run["run_id"])
                finally:
                    conn.close()
        conn = db.get_conn()
        try:
            rbac.audit(conn, "system", "webhook.etl.run", target="run#" + str(run["seq"]),
                       detail=f"n8n 触发全链路 · 差异 {run['diff_count']} 笔" + (f" · AI {ai_res['mode']}" if ai_res else ""),
                       actor="n8n Workflow（自动化）")
            conn.commit()
        finally:
            conn.close()
        return {"ok": True, "event": event, "source": payload.source, "run": run, "ai": ai_res}

    if event == "ai.attribute":
        rid = _latest_run_id()
        if rid is None:
            raise HTTPException(status_code=409, detail="尚未执行 ETL")
        with AI_LOCK:
            conn = db.get_conn()
            try:
                ai_res = ai.attribute_run(conn, rid)
                rbac.audit(conn, "system", "webhook.ai.attribute", target="run",
                           detail=f"n8n 触发 AI 归因 · mode={ai_res['mode']} · {ai_res['updated']}/{ai_res['diffs']} 条",
                           actor="n8n Workflow（自动化）")
                conn.commit()
            finally:
                conn.close()
        return {"ok": True, "event": event, "source": payload.source, "run": {"run_id": rid}, "ai": ai_res}

    raise HTTPException(status_code=400, detail=f"未知 event: {event}（支持 etl.run / ai.attribute）")


@app.get("/api/diffs/export.csv", tags=["recon"])
def api_export_csv(role: str = Depends(rbac.require("export"))):
    """导出最近一次 run 的差异明细 CSV（UTF-8 BOM，Excel 直接打开不乱码）；导出行为写审计。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    conn = db.get_conn()
    try:
        items = db.rows(conn, "SELECT * FROM recon_diffs WHERE run_id = ? ORDER BY diff_amount_cny DESC, order_no", (rid,))
        rbac.audit(conn, role, "export.csv", target="diffs", detail=f"导出差异明细 {len(items)} 笔")
        conn.commit()
    finally:
        conn.close()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["订单号", "平台", "店铺", "差异类型", "差异类型说明", "币种", "平台净结算", "ERP金额", "银行回款",
                     "差异金额", "差异金额(CNY)", "AI类别", "AI类别说明", "根因", "建议动作", "置信度", "需人工",
                     "归因模式", "处理状态", "明细"])
    for d in items:
        writer.writerow([
            d["order_no"], PLATFORM_LABELS.get(d["platform"], d["platform"]),
            seed.STORE_NAMES.get(d["store"], d["store"] or ""), d["diff_type"],
            DIFF_TYPE_LABELS.get(d["diff_type"], d["diff_type"]), d["currency"],
            "" if d["statement_amount"] is None else f"{d['statement_amount']:.2f}",
            "" if d["erp_amount"] is None else f"{d['erp_amount']:.2f}",
            "" if d["received_amount"] is None else f"{d['received_amount']:.2f}",
            f"{d['diff_amount']:.2f}", f"{d['diff_amount_cny']:.2f}",
            d["ai_category"] or "", ai.CATEGORY_LABELS.get(d["ai_category"] or "", ""),
            d["ai_root_cause"] or "", d["ai_action"] or "",
            "" if d["ai_confidence"] is None else f"{d['ai_confidence']:.2f}",
            "是" if d["ai_need_human"] else "否", d["ai_mode"] or "",
            REVIEW_LABELS.get(d.get("review_status") or "open", "待处理"), d["detail"] or "",
        ])
    data = "\ufeff" + buf.getvalue()
    return Response(
        content=data.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="recon_diffs.csv"'},
    )


@app.get("/api/sql", tags=["meta"])
def api_sql():
    """核心 SQL 面板数据：sql = 后端实际执行语句，audit_sql = 点「运行」时现场执行的只读查询。"""
    return {"items": etl.SQL_SNIPPETS}


class SqlRunIn(BaseModel):
    id: str


@app.post("/api/sql/run", tags=["meta"])
def api_sql_run(payload: SqlRunIn):
    """在 SQLite 里现场执行只读校验查询（白名单，只允许 SQL_AUDIT 里的 4 条 SELECT）。"""
    rid = _latest_run_id()
    if rid is None:
        raise HTTPException(status_code=409, detail="尚未执行 ETL")
    if payload.id not in etl.SQL_AUDIT:
        raise HTTPException(status_code=400, detail=f"未知 SQL: {payload.id}")
    return {"ok": True, **etl.run_sql_audit(payload.id, rid)}


# ---------------------------------------------------------------------------
# 真实账单导入（仅财务主管）：上传 CSV → 规范化落 ODS → 重跑 ETL；可恢复演示数据
# ---------------------------------------------------------------------------


@app.post("/api/upload/statement", tags=["upload"])
async def api_upload_statement(
    platform: str = Form(...),
    file: UploadFile = File(...),
    role: str = Depends(rbac.require("upload")),
):
    data = await file.read(importer.MAX_BYTES + 1)
    try:
        info = importer.import_statement(platform, file.filename or "upload.csv", data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    run = etl.run_etl(trigger="upload")
    conn = db.get_conn()
    try:
        rbac.audit(conn, role, "upload.statement", target=info["platform_label"] + "账单",
                   detail=f"导入 {info['file']} · {info['rows']} 行 → 重算差异 {run['diff_count']} 笔（run #{run['seq']}）")
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "import": info, "run": run}


@app.get("/api/upload/sample", tags=["upload"])
def api_upload_sample(platform: str = Query(default="tmall")):
    """下载示例账单（中文表头 + 脏格式 + 一行非法数据），可直接用来演示上传。"""
    text = importer.sample_csv(platform)
    return Response(
        content=("\ufeff" + text).encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="sample_statement_{platform}.csv"'},
    )


@app.post("/api/upload/reset", tags=["upload"])
def api_upload_reset(role: str = Depends(rbac.require("upload"))):
    """恢复演示数据：把备份的原始账单放回，删除备份，并重跑一次 ETL。"""
    info = importer.reset_demo_data()
    run = etl.run_etl(trigger="reset")
    conn = db.get_conn()
    try:
        rbac.audit(conn, role, "upload.reset", target="演示数据", detail=f"恢复平台：{'、'.join(info['restored']) or '（无备份，重新生成）'} → 差异 {run['diff_count']} 笔")
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "reset": info, "run": run}
