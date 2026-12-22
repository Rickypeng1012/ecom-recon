"""AI 对账助手：基于本期对账数据的流式对话。

- 上下文：直接复用 main 的同一套口径（overview + 结算单 + 差异明细），保证「助手说的数字 = 页面上的数字」；
- 流式：DeepSeek / OpenAI 兼容接口 SSE 流式转发（data: {"delta": "..."}）；
- 兜底：未配置 Key 或调用失败时，用规则应答按真实数据拼出回答，同样以流式返回（mode=rule）。
"""
from __future__ import annotations

import json
import re
import time
from typing import Iterator

import httpx

from app import ai, db, seed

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
REVIEW_LABELS = {"open": "待处理", "processing": "处理中", "confirmed": "已确认", "ignored": "已忽略"}

SYSTEM_PROMPT = """你是「星城影像器材」财务部的 AI 对账助手，服务对象是财务和运营同事。
规则：
1. 只依据【本期对账数据】回答，绝不编造数据里没有的数字或订单；数据里没有的，就直说“本期数据里没有这项”。
2. 中文、专业但口语化，像资深财务同事。先给结论，再给依据，最后给可执行的动作建议。
3. 用具体数字说话（金额保留两位小数，人民币写 ¥，美元写 $ 或注明 USD）。
4. 提到具体差异订单时，写成原始订单号（如 TM-1003），前端会自动把它变成可点击链接。
5. 用短段落和「- 」列表组织，不要用 Markdown 表格、不要用 # 标题；除非用户要求展开，控制在 220 字以内。"""


def _order_ids_in(text: str) -> list[str]:
    ids = re.findall(r"(?:TM|DY|AM)-\d{4}", (text or "").upper())
    out: list[str] = []
    for i in ids:
        if i not in out:
            out.append(i)
    return out[:2]


def build_context(conn, rid: str, question: str) -> dict:
    from app import main as main_mod  # 延迟导入：复用同一套口径

    ov = main_mod._build_overview()
    k = ov["kpi"]
    stmts = main_mod._build_statements().get("rows", [])
    diffs = [dict(r) for r in conn.execute(
        "SELECT * FROM recon_diffs WHERE run_id = ? ORDER BY diff_amount_cny DESC", (rid,)
    )]

    ctx: dict = {
        "公司": "星城影像器材（天猫 / 抖音 / 亚马逊 3 平台 5 家店铺）",
        "对账周期": f"{ov['date_range']['min_date']} ~ {ov['date_range']['max_date']}（含双 12 大促）",
        "核心指标_CNY": {
            "GMV": k["gmv"], "净结算": k["net_settlement"], "毛利": k["gross_profit"], "毛利率": k["gross_margin"],
            "GMV近6日环比": k.get("gmv_wow"), "订单量近6日环比": k.get("orders_wow"),
        },
        "对账结果": {
            "去重后订单": k["orders"], "无差异订单": k["matched_orders"], "一致率": k["match_rate"],
            "差异笔数": k["diff_count"], "差异金额_CNY": k["diff_amount_cny"],
            "需人工复核": k["need_human"], "已确认": k["review_confirmed"], "已忽略": k["review_ignored"],
        },
        "数据质量": {"原始行": k["raw_rows"], "清洗行": k["clean_rows"], "拒收": k["rejected_rows"], "重复": k["dup_rows"]},
        "平台表现": [
            {"平台": p["label"], "订单": p["orders"], "GMV": p["gmv"], "净结算": p["net_settlement"],
             "毛利": p["gross_profit"], "毛利率": p["gross_margin"], "差异笔数": p["diff_count"],
             "差异金额_CNY": p["diff_amount_cny"], "一致率": p["match_rate"]}
            for p in ov["platforms"]
        ],
        "店铺排行": [
            {"店铺": s["label"], "平台": s["platform_label"], "订单": s["orders"], "GMV": s["gmv"],
             "净结算": s["net_settlement"], "差异笔数": s["diff_count"], "差异金额_CNY": s["diff_amount_cny"]}
            for s in ov["stores"]
        ],
        "结算单": [
            {"结算单号": s["no"], "店铺": s["store_label"], "周期": s["period_label"], "订单": s["orders"],
             "应结_CNY": s["net_cny"], "已回款_CNY": s["received_cny"], "未回款_CNY": s["unpaid_cny"],
             "差异笔数": s["diff_count"], "状态": s["status_label"]}
            for s in stmts
        ],
        "差异类型分布": [
            {"类型": DIFF_TYPE_LABELS.get(t["diff_type"], t["diff_type"]), "笔数": t["count"], "金额_CNY": t["amount_cny"]}
            for t in ov["diff_types"]
        ],
        "差异明细": [
            {"订单号": d["order_no"], "平台": PLATFORM_LABELS.get(d["platform"], d["platform"]),
             "店铺": seed.STORE_NAMES.get(d["store"], d["store"] or ""),
             "类型": DIFF_TYPE_LABELS.get(d["diff_type"], d["diff_type"]), "币种": d["currency"],
             "差异原币": d["diff_amount"], "差异CNY": d["diff_amount_cny"], "明细": d["detail"],
             "AI根因": d["ai_root_cause"], "AI建议": d["ai_action"], "置信度": d["ai_confidence"],
             "需人工": bool(d["ai_need_human"]), "处理状态": REVIEW_LABELS.get(d.get("review_status") or "open")}
            for d in diffs
        ],
    }

    # 用户问到具体订单时，附带该订单的 360 信息
    focus = []
    for ono in _order_ids_in(question):
        d = next((x for x in diffs if x["order_no"] == ono), None)
        if d is None:
            continue
        erp = conn.execute("SELECT * FROM erp_orders WHERE order_no = ?", (ono,)).fetchone()
        banks = [dict(b) for b in conn.execute(
            "SELECT payout_date, received_amount, currency, channel FROM bank_settlements WHERE order_no = ?", (ono,))]
        raw_cnt = conn.execute(
            "SELECT COUNT(*) FROM raw_statement WHERE run_id = ? AND UPPER(TRIM(order_no)) = ?", (rid, ono)).fetchone()[0]
        focus.append({
            "订单号": ono, "店铺": seed.STORE_NAMES.get(d["store"], d["store"] or ""),
            "类型": DIFF_TYPE_LABELS.get(d["diff_type"], d["diff_type"]), "币种": d["currency"],
            "平台净结算": d["statement_amount"], "ERP销售额": d["erp_amount"], "银行回款": d["received_amount"],
            "差异原币": d["diff_amount"], "差异CNY": d["diff_amount_cny"], "明细": d["detail"],
            "ERP状态": erp["order_status"] if erp else "ERP 查无此单", "银行回款记录": banks,
            "账单原始行数": raw_cnt, "AI根因": d["ai_root_cause"], "AI建议": d["ai_action"],
            "人工状态": REVIEW_LABELS.get(d.get("review_status") or "open"),
        })
    if focus:
        ctx["用户问到的订单"] = focus
    return ctx


def rule_answer(ctx: dict, question: str) -> str:
    """无 Key / 调用失败时的规则应答：全部用本期真实数据拼装。"""
    q = question or ""
    diffs = ctx["差异明细"]
    k = ctx["核心指标_CNY"]
    r = ctx["对账结果"]

    ids = _order_ids_in(q)
    if ids:
        foc = (ctx.get("用户问到的订单") or [None])[0]
        if foc:
            return (
                f"{foc['订单号']} 是「{foc['类型']}」，差异 ¥{foc['差异CNY']:.2f}（{foc['明细']}）。\n"
                f"- 链路：平台净结算 {foc['平台净结算']} / ERP 销售额 {foc['ERP销售额']}（ERP状态：{foc['ERP状态']}） / 银行回款 {foc['银行回款']}\n"
                f"- 归因：{foc['AI根因']}\n"
                f"- 建议：{foc['AI建议']}\n"
                f"- 人工状态：{foc['人工状态']}（当前未配置大模型 Key，以上为规则应答；配置后可获得更细致的解读）"
            )
        return f"本期差异明细里没有 {ids[0]} 这笔订单；本期共 {r['差异笔数']} 笔差异，可以在对账工作台按类型筛选。"

    if "重复" in q:
        rows = [d for d in diffs if d["类型"] == "重复结算"]
        total = sum(d["差异CNY"] for d in rows)
        lines = [f"本期重复结算 {len(rows)} 笔，合计多结 ¥{total:.2f}，优先级最高（钱已经多付出去）："]
        lines += [f"- {d['订单号']}（{d['平台']} · {d['店铺']}）：多结 ¥{d['差异CNY']:.2f} → {d['AI建议']}" for d in rows]
        lines.append("动作：调取结算批次号，今天内统一向平台发起冲回。")
        return "\n".join(lines)

    if any(w in q for w in ("平台", "哪个", "最大", "对比")):
        ps = sorted(ctx["平台表现"], key=lambda p: -p["差异金额_CNY"])
        lines = [f"按差异金额看，{ps[0]['平台']} 最需要关注：{ps[0]['差异笔数']} 笔 / ¥{ps[0]['差异金额_CNY']:,.2f}，一致率 {ps[0]['一致率'] * 100:.1f}%。"]
        lines += [
            f"- {p['平台']}：差异 {p['差异笔数']} 笔 ¥{p['差异金额_CNY']:,.2f}，GMV ¥{p['GMV']:,.2f}，净结算 ¥{p['净结算']:,.2f}，一致率 {p['一致率'] * 100:.1f}%"
            for p in ps
        ]
        lines.append(f"整体差异 {r['差异笔数']} 笔合计 ¥{r['差异金额_CNY']:,.2f}，大头是重复结算和已退款仍结算，建议先处理这两类。")
        return "\n".join(lines)

    type_txt = "、".join(f"{t['类型']} {t['笔数']} 笔" for t in ctx["差异类型分布"])
    top = diffs[0]
    if any(w in q for w in ("日报", "群里", "播报", "简报", "总结")):
        return (
            f"【对账日报｜12/01–12/18】3 平台 5 店铺共 {r['去重后订单']} 单，GMV ¥{k['GMV']:,.2f}，净结算 ¥{k['净结算']:,.2f}，毛利率 {k['毛利率'] * 100:.1f}%。\n"
            f"对账一致率 {r['一致率'] * 100:.1f}%（{r['无差异订单']}/{r['去重后订单']}），差异 {r['差异笔数']} 笔合计 ¥{r['差异金额_CNY']:,.2f}：{type_txt}。\n"
            f"最需关注：{top['订单号']}（{top['类型']}，¥{top['差异CNY']:,.2f}），需人工复核 {r['需人工复核']} 笔。\n"
            f"今日动作：先冲回 3 笔重复结算，再跟进回款未到的订单。"
        )

    return (
        f"本期（12/01–12/18）整体：GMV ¥{k['GMV']:,.2f}，净结算 ¥{k['净结算']:,.2f}，毛利 ¥{k['毛利']:,.2f}（毛利率 {k['毛利率'] * 100:.1f}%）。\n"
        f"对账：{r['去重后订单']} 单中 {r['无差异订单']} 单一致（{r['一致率'] * 100:.1f}%），差异 {r['差异笔数']} 笔 / ¥{r['差异金额_CNY']:,.2f}（{type_txt}），需人工复核 {r['需人工复核']} 笔。\n"
        f"最该先看 {top['订单号']}（{top['类型']}，¥{top['差异CNY']:,.2f}）：{top['AI根因']}。\n"
        f"可以继续问我：“哪个平台差异最大”“重复结算有哪几笔”“TM-1008 为什么还在结算”。"
    )


def _chunks(text: str, size: int = 7) -> Iterator[str]:
    for i in range(0, len(text), size):
        yield text[i:i + size]


def _sse(obj: dict) -> str:
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


def stream_chat(rid: str, messages: list[dict]) -> Iterator[str]:
    user_msgs = [m for m in messages if m.get("role") == "user" and m.get("content")]
    question = str(user_msgs[-1]["content"]) if user_msgs else ""
    cfg = ai.llm_config()

    conn = db.get_conn()
    try:
        ctx = build_context(conn, rid, question)
    except Exception as exc:  # noqa: BLE001
        yield _sse({"delta": f"（加载本期数据上下文失败：{type(exc).__name__}: {exc}）"})
        yield _sse({"done": True, "mode": "rule"})
        return
    finally:
        conn.close()

    history = [
        {"role": m["role"], "content": str(m.get("content") or "")[:2000]}
        for m in messages[-8:] if m.get("role") in ("user", "assistant")
    ]

    if not cfg["key"]:
        for chunk in _chunks(rule_answer(ctx, question)):
            yield _sse({"delta": chunk})
            time.sleep(0.012)
        yield _sse({"done": True, "mode": "rule"})
        return

    produced = False
    try:
        body = {
            "model": cfg["model"], "temperature": 0.3, "stream": True,
            "messages": [{"role": "system", "content": SYSTEM_PROMPT + "\n\n【本期对账数据】\n" + json.dumps(ctx, ensure_ascii=False)}] + history,
        }
        timeout = httpx.Timeout(60.0, connect=10.0)
        with httpx.stream(
            "POST", f"{cfg['base_url']}/chat/completions",
            headers={"Authorization": f"Bearer {cfg['key']}", "Content-Type": "application/json"},
            json=body, timeout=timeout,
        ) as resp:
            resp.raise_for_status()
            for line in resp.iter_lines():
                if not line or not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    j = json.loads(data)
                except json.JSONDecodeError:
                    continue
                delta = (j.get("choices") or [{}])[0].get("delta", {}).get("content")
                if delta:
                    produced = True
                    yield _sse({"delta": delta})
        yield _sse({"done": True, "mode": "llm", "model": cfg["model"]})
    except Exception as exc:  # noqa: BLE001
        if not produced:
            for chunk in _chunks(rule_answer(ctx, question)):
                yield _sse({"delta": chunk})
                time.sleep(0.008)
            yield _sse({"done": True, "mode": "rule", "error": f"{type(exc).__name__}: {str(exc)[:140]}"})
        else:
            yield _sse({"done": True, "mode": "llm", "error": "stream interrupted"})
