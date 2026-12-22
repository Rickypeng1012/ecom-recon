"""AI 差异归因：LLM 结构化输出（Pydantic 强校验 + 最多 3 次重试）+ 规则引擎兜底 + 审计。

设计要点（面试可讲）：
- 无 LLM_API_KEY 或全部尝试失败时自动降级为规则表，mode=rule，页面徽章明确标注；
- LLM 漏返回 / 校验不通过的条目用规则补齐（这些行 ai_mode=rule，其余 ai_mode=llm）；
- 每个批次都写 ai_runs 审计表（模型、模式、尝试次数、耗时、错误），可追溯。
"""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field, ValidationError

CATEGORIES = [
    "DUPLICATE_CHARGE",
    "REFUND_TIMING",
    "ORDER_SYNC",
    "AMOUNT_DISCREPANCY",
    "PAYOUT_TIMING",
    "BANK_FEE",
]
CATEGORY_LABELS = {
    "DUPLICATE_CHARGE": "重复计费",
    "REFUND_TIMING": "退款未冲回",
    "ORDER_SYNC": "订单未同步",
    "AMOUNT_DISCREPANCY": "金额口径",
    "PAYOUT_TIMING": "回款时点",
    "BANK_FEE": "手续费/汇损",
}

RULE_ENGINE_MODEL = "rule-engine"

# 规则兜底表：按 diff_type 给出确定性归因（LLM 不可用时的降级路径）
RULE_TABLE: dict[str, dict[str, Any]] = {
    "DUPLICATE_SETTLEMENT": {
        "category": "DUPLICATE_CHARGE",
        "root_cause": "同一订单在平台账单中被重复结算，疑似重跑批次或补单未去重",
        "suggested_action": "调取结算批次号核对，向平台申请冲回重复结算款项",
        "confidence": 0.92,
        "need_human": True,
    },
    "REFUND_STILL_SETTLED": {
        "category": "REFUND_TIMING",
        "root_cause": "ERP 已完成退款，但平台账单仍按原净额结算，退款未冲回",
        "suggested_action": "确认退款完成时间，向平台发起冲回或在下期结算中抵扣",
        "confidence": 0.90,
        "need_human": True,
    },
    "MISSING_IN_ERP": {
        "category": "ORDER_SYNC",
        "root_cause": "平台已结算并回款，但 ERP 中查无此单，疑似订单未回传或漏推",
        "suggested_action": "核对平台订单回传日志，在 ERP 中补录订单并重跑对账",
        "confidence": 0.86,
        "need_human": True,
    },
    "AMOUNT_MISMATCH": {
        "category": "AMOUNT_DISCREPANCY",
        "root_cause": "平台成交额与 ERP 销售额不一致，疑似改价或优惠未同步",
        "suggested_action": "导出订单明细核对改价记录，统一成交口径后调整 ERP 销售额",
        "confidence": 0.84,
        "need_human": True,
    },
    "MISSING_PAYOUT": {
        "category": "PAYOUT_TIMING",
        "root_cause": "平台已结算但银行流水中尚无对应回款，疑似仍在结算周期内",
        "suggested_action": "确认平台结算单与放款日，超过 T+N 未到账再发起催收",
        "confidence": 0.88,
        "need_human": False,
    },
    "PAYOUT_MISMATCH": {
        "category": "BANK_FEE",
        "root_cause": "银行回款小于平台净结算，疑似手续费、汇损或分批回款",
        "suggested_action": "核对回款批次与手续费明细，按笔拆分差异并冲销",
        "confidence": 0.82,
        "need_human": True,
    },
    "ERP_ONLY": {
        "category": "ORDER_SYNC",
        "root_cause": "ERP 已有已结算订单，但平台账单无对应记录，疑似未回传或未到结算周期",
        "suggested_action": "确认平台订单状态与结算周期，若超期未结算联系平台补单",
        "confidence": 0.80,
        "need_human": False,
    },
}

SYSTEM_PROMPT = (
    "你是一名电商财务对账分析师。你会收到一批已由规则引擎识别出的对账差异，请逐条给出归因。"
    "只输出一个 JSON 对象，格式为："
    '{"items":[{"order_no":"...","diff_type":"...","category":"...","root_cause":"...",'
    '"suggested_action":"...","confidence":0.0,"need_human":false}]}。'
    "category 只能取以下之一：" + ", ".join(CATEGORIES) + "。"
    "root_cause 说明差异如何产生（尽量引用金额/币种等具体数字），suggested_action 给出下一步处理动作，"
    "两者都用中文、各不超过 60 字；confidence 为 0~1 的把握度；need_human 表示是否必须人工复核。不要输出任何其他文字。"
)


def _load_dotenv() -> None:
    """读取项目根目录 .env（不覆盖已存在的环境变量；不引入额外依赖）。"""
    env_file = Path(__file__).resolve().parent.parent / ".env"
    if not env_file.exists():
        return
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value
    except OSError:
        pass


_load_dotenv()


def llm_config() -> dict[str, str]:
    return {
        "key": (os.getenv("LLM_API_KEY") or "").strip(),
        "base_url": (os.getenv("LLM_BASE_URL") or "https://api.deepseek.com/v1").strip().rstrip("/"),
        "model": (os.getenv("LLM_MODEL") or "deepseek-chat").strip(),
    }


def llm_available() -> bool:
    return bool(llm_config()["key"])


class AttributionItem(BaseModel):
    """LLM 输出的强校验模型：字段/枚举/置信度区间/文本长度全部约束。"""

    order_no: str = Field(min_length=2, max_length=40)
    diff_type: str = Field(default="", max_length=40)
    category: Literal[
        "DUPLICATE_CHARGE",
        "REFUND_TIMING",
        "ORDER_SYNC",
        "AMOUNT_DISCREPANCY",
        "PAYOUT_TIMING",
        "BANK_FEE",
    ]
    root_cause: str = Field(min_length=4, max_length=160)
    suggested_action: str = Field(min_length=4, max_length=160)
    confidence: float = Field(ge=0.0, le=1.0)
    need_human: bool


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _fetch_diffs(conn, run_id: str) -> list[dict]:
    return [dict(r) for r in conn.execute(
        "SELECT * FROM recon_diffs WHERE run_id = ? ORDER BY platform, order_no", (run_id,)
    ).fetchall()]


def _update_diff(conn, run_id: str, order_no: str, item: dict, mode: str) -> None:
    conn.execute(
        """UPDATE recon_diffs
           SET ai_category = ?, ai_root_cause = ?, ai_action = ?, ai_confidence = ?, ai_need_human = ?, ai_mode = ?
           WHERE run_id = ? AND order_no = ?""",
        (
            item["category"], item["root_cause"], item["suggested_action"],
            float(item["confidence"]), 1 if item["need_human"] else 0, mode, run_id, order_no,
        ),
    )


def _record_ai_run(conn, run_id: str, diffs: int, model: str, mode: str, attempts: int,
                   ok: bool, error: str | None, latency_ms: int = 0) -> None:
    conn.execute(
        """INSERT INTO ai_runs (run_id, batch_id, diffs, model, mode, attempts, latency_ms, ok, error, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)""",
        (run_id, uuid.uuid4().hex[:12], diffs, model, mode, attempts, latency_ms, 1 if ok else 0, error, _now()),
    )


def _rule_for(diff_type: str) -> dict:
    return RULE_TABLE.get(diff_type) or RULE_TABLE["ERP_ONLY"]


def apply_rule_attribution(conn, run_id: str, record: bool = True) -> dict:
    """规则引擎归因：ETL 结束时先跑一遍做占位（<1ms），也是 LLM 失败时的降级路径。"""
    diffs = _fetch_diffs(conn, run_id)
    if not diffs:
        return {"mode": "rule", "model": RULE_ENGINE_MODEL, "diffs": 0, "updated": 0,
                "attempts": 0, "latency_ms": 0, "ok": True, "error": None, "fallback_filled": 0}
    for d in diffs:
        _update_diff(conn, run_id, d["order_no"], _rule_for(d["diff_type"]), "rule")
    if record:
        _record_ai_run(conn, run_id, len(diffs), RULE_ENGINE_MODEL, "rule", 0, True, None, 0)
    conn.commit()
    return {"mode": "rule", "model": RULE_ENGINE_MODEL, "diffs": len(diffs), "updated": len(diffs),
            "attempts": 0, "latency_ms": 0, "ok": True, "error": None, "fallback_filled": len(diffs)}


def _call_llm(diffs: list[dict], cfg: dict) -> Any:
    payload = {
        "diffs": [
            {
                "order_no": d["order_no"], "platform": d["platform"], "diff_type": d["diff_type"],
                "currency": d["currency"], "statement_amount": d["statement_amount"],
                "erp_amount": d["erp_amount"], "received_amount": d["received_amount"],
                "diff_amount": d["diff_amount"], "detail": d["detail"],
            }
            for d in diffs
        ]
    }
    body = {
        "model": cfg["model"],
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ],
    }
    resp = httpx.post(
        f"{cfg['base_url']}/chat/completions",
        headers={"Authorization": f"Bearer {cfg['key']}", "Content-Type": "application/json"},
        json=body,
        timeout=40.0,
    )
    resp.raise_for_status()
    content = resp.json()["choices"][0]["message"]["content"]
    return _extract_json(content)


def _extract_json(text: str) -> Any:
    """容忍 ```json 代码块 / 前后说明文字，提取第一段合法 JSON。"""
    t = (text or "").strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
        t = re.sub(r"\s*```$", "", t)
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        m = re.search(r"[\{\[].*[\}\]]", t, re.S)
        if not m:
            raise ValueError("模型输出中找不到 JSON")
        return json.loads(m.group(0))


def _validate_items(data: Any, expected: set[str]) -> dict[str, dict]:
    if isinstance(data, dict):
        items = data.get("items") or data.get("attributions") or data.get("results") or []
    else:
        items = data
    if not isinstance(items, list):
        raise ValueError("模型输出不是 JSON 数组")
    out: dict[str, dict] = {}
    for raw in items:
        if not isinstance(raw, dict):
            continue
        try:
            item = AttributionItem.model_validate(raw)
        except ValidationError:
            continue
        if item.order_no not in expected:
            continue
        out[item.order_no] = item.model_dump()
    return out


def attribute_run(conn, run_id: str) -> dict:
    """对某次 run 的差异做归因：优先 LLM，失败/缺 Key 自动降级规则引擎。"""
    cfg = llm_config()
    diffs = _fetch_diffs(conn, run_id)
    if not diffs:
        return {"mode": "rule", "model": RULE_ENGINE_MODEL, "diffs": 0, "updated": 0, "attempts": 0,
                "latency_ms": 0, "ok": True, "error": None, "fallback_filled": 0,
                "ai_available": bool(cfg["key"])}

    if not cfg["key"]:
        res = apply_rule_attribution(conn, run_id)
        res.update({"ai_available": False, "error": "未配置 LLM_API_KEY，使用规则引擎"})
        return res

    t0 = time.perf_counter()
    attempts = 0
    last_error: str | None = None
    items: dict[str, dict] = {}
    for attempt in range(1, 4):
        attempts = attempt
        try:
            raw = _call_llm(diffs, cfg)
            parsed = _validate_items(raw, {d["order_no"] for d in diffs})
            if not parsed:
                raise ValueError("模型返回的条目全部未通过 Pydantic 校验")
            items = parsed
            last_error = None
            break
        except Exception as exc:  # noqa: BLE001 - 网络 / 解析 / 校验异常统一重试
            last_error = f"{type(exc).__name__}: {str(exc)[:180]}"
    latency_ms = int((time.perf_counter() - t0) * 1000)

    if items:
        updated = 0
        filled = 0
        for d in diffs:
            item = items.get(d["order_no"])
            if item is None:
                _update_diff(conn, run_id, d["order_no"], _rule_for(d["diff_type"]), "rule")
                filled += 1
            else:
                _update_diff(conn, run_id, d["order_no"], item, "llm")
                updated += 1
        _record_ai_run(conn, run_id, len(diffs), cfg["model"], "llm", attempts, True, None, latency_ms)
        conn.commit()
        return {"mode": "llm", "model": cfg["model"], "diffs": len(diffs), "updated": updated,
                "fallback_filled": filled, "attempts": attempts, "latency_ms": latency_ms, "ok": True,
                "error": (f"{filled} 条模型未返回，已用规则补齐" if filled else None), "ai_available": True}

    # 全部尝试失败 → 规则兜底，但审计里保留失败原因
    res = apply_rule_attribution(conn, run_id, record=False)
    _record_ai_run(conn, run_id, len(diffs), cfg["model"], "rule", attempts, False, last_error, latency_ms)
    conn.commit()
    res.update({"attempts": attempts, "latency_ms": latency_ms, "ok": False, "error": last_error,
                "fallback_filled": len(diffs), "ai_available": True})
    return res
