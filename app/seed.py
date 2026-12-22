"""模拟数据生成：固定随机种子 20261222，产出 data/raw 下 5 个原始 CSV。

埋点（确定性，与 tests/test_recon.py 对齐）：
- 15 笔平台侧差异：重复结算 3 / 已退款仍结算 3 / 平台有·ERP无 2 / 金额不符 1 / 回款未到 3 / 回款少打 3
- 1 笔 ERP 侧差异：ERP 有单·平台无结算（TM-9001）
- 2 行脏数据被拒收：TM-9101（qty=0）、DY-9201（成交金额为 "-"）

脏数据形态（贴近真实导出的平台账单）：
- 天猫：¥ 前缀、千分位、YYYY/MM/DD、行尾空格/小写订单号、币种别名 RMB
- 抖音：YYYY-MM-DD HH:MM:SS、空值（推广费为空）、千分位
- 亚马逊：$ 前缀、m/d/yyyy 与 yyyy-mm-dd 混用、币种小写 usd
"""
from __future__ import annotations

import csv
import random
from datetime import date, datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

from app import db

SEED = 20261222
CENT = Decimal("0.01")

# 商品目录：影像器材（贴合「星城影像器材」业务），价格为平台币种原值
CATALOG: dict[str, list[tuple[str, int]]] = {
    "tmall": [
        ("CAM-A7M4", 15999), ("CAM-R6", 13999), ("LENS-50F18", 1999), ("GIMBAL-S1", 1299),
        ("TRI-CF1", 899), ("LIGHT-P60", 459), ("FILTER-ND8", 329),
    ],
    "douyin": [
        ("CAM-A7M4", 15999), ("CAM-R6", 13999), ("LENS-50F18", 1999), ("GIMBAL-S1", 1299),
        ("TRI-CF1", 899), ("LIGHT-P60", 459), ("FILTER-ND8", 329),
    ],
    "amazon": [
        ("CAM-A7M4", 1899), ("CAM-R6", 1699), ("LENS-50F18", 259), ("GIMBAL-S1", 179),
        ("TRI-CF1", 119), ("LIGHT-P60", 59), ("FILTER-ND8", 45),
    ],
}

PLATFORMS: dict[str, dict] = {
    "tmall": {"prefix": "TM-", "start": 1001, "count": 34, "comm": Decimal("0.05"),
              "promo": [Decimal("0"), Decimal("0"), Decimal("0.01"), Decimal("0.02")],
              "ship": [12, 15, 18, 22], "currency": "CNY"},
    "douyin": {"prefix": "DY-", "start": 2001, "count": 28, "comm": Decimal("0.05"),
               "promo": [Decimal("0"), Decimal("0"), Decimal("0.01"), Decimal("0.02")],
               "ship": [12, 15, 18, 22], "currency": "CNY"},
    "amazon": {"prefix": "AM-", "start": 3001, "count": 20, "comm": Decimal("0.15"),
               "promo": [Decimal("0"), Decimal("0"), Decimal("0"), Decimal("0.02")],
               "ship": [3, 4, 5, 6], "currency": "USD"},
}

ANOMALIES: dict[str, str] = {
    "TM-1003": "dup", "TM-1008": "refund", "TM-1015": "no_payout", "TM-1022": "payout_short",
    "TM-1025": "amount_mismatch",
    "DY-2007": "dup", "DY-2012": "missing_erp", "DY-2019": "refund", "DY-2020": "no_payout",
    "DY-2025": "payout_short",
    "AM-3003": "refund", "AM-3005": "missing_erp", "AM-3008": "payout_short", "AM-3013": "no_payout",
    "AM-3016": "dup",
}

# 回款少打的金额（原币）
PAYOUT_SHORT: dict[str, Decimal] = {
    "TM-1022": Decimal("3.50"),
    "DY-2025": Decimal("3.50"),
    "AM-3008": Decimal("1.20"),
}

CHANNELS: dict[str, list[str]] = {
    "tmall": ["支付宝", "网商银行", "支付宝"],
    "douyin": ["抖音支付", "网商银行", "抖音支付"],
    "amazon": ["Amazon Pay", "派安盈 PingPong"],
}

# 店铺：3 个平台共 5 家店（(店铺码, 中文名, 短码, 订单占比)）
STORES: dict[str, list[tuple[str, str, str, float]]] = {
    "tmall": [("tmall-flagship", "天猫旗舰店", "TMF", 0.62), ("tmall-specialty", "天猫影像专营店", "TMS", 0.38)],
    "douyin": [("dy-official", "抖音官方旗舰店", "DYF", 0.60), ("dy-specialty", "抖音影像专营店", "DYS", 0.40)],
    "amazon": [("amazon-us", "Amazon 北美店", "AMZ", 1.0)],
}
STORE_NAMES: dict[str, str] = {code: name for opts in STORES.values() for code, name, _s, _r in opts}
STORE_SHORTS: dict[str, str] = {code: short for opts in STORES.values() for code, _n, short, _r in opts}
STORE_NAME_TO_CODE: dict[str, str] = {name: code for opts in STORES.values() for code, name, _s, _r in opts}

STATEMENT_HEADER = ["order_no", "store", "statement_date", "sku", "qty", "gross_amount",
                    "commission", "promo_fee", "refund_amount", "currency"]
ERP_HEADER = ["order_no", "platform", "store", "sku", "qty", "sale_amount", "cost_amount",
              "shipping_cost", "order_status", "order_time", "currency"]
BANK_HEADER = ["payout_date", "order_no", "received_amount", "currency", "channel"]


def q2(value) -> Decimal:
    return Decimal(str(value)).quantize(CENT, rounding=ROUND_HALF_UP)


def _pick_store(rng: random.Random, platform: str) -> tuple[str, str]:
    r = rng.random()
    acc = 0.0
    for code, name, _short, share in STORES[platform]:
        acc += share
        if r <= acc:
            return code, name
    code, name, _short, _share = STORES[platform][-1]
    return code, name


def _build_orders(rng: random.Random):
    """生成订单（含异常改造）、ERP 行、银行回款行。"""
    orders, erps, banks = [], [], []
    start_day = date(2026, 12, 1)

    for platform, cfg in PLATFORMS.items():
        for i in range(cfg["count"]):
            oid = f"{cfg['prefix']}{cfg['start'] + i}"
            anomaly = ANOMALIES.get(oid)
            store_code, store_name = _pick_store(rng, platform)
            sku, price = rng.choice(CATALOG[platform])
            qty = rng.choice([1, 1, 1, 2])
            gross = q2(price * qty)
            commission = q2(gross * cfg["comm"])
            promo = q2(gross * rng.choice(cfg["promo"]))
            refund = Decimal("0.00")
            net = (gross - commission - promo - refund).quantize(CENT)
            day = start_day + timedelta(days=rng.randint(0, 17))
            hh, mm, ss = rng.randint(8, 22), rng.randint(0, 59), rng.randint(0, 59)
            cost_unit = q2(Decimal(price) * Decimal(str(round(rng.uniform(0.74, 0.82), 2))))
            cost = q2(cost_unit * qty)
            shipping = q2(rng.choice(cfg["ship"]))

            erp = {
                "order_no": oid, "platform": platform.upper(), "store": store_name, "sku": sku, "qty": qty,
                "sale_amount": gross, "cost_amount": cost, "shipping_cost": shipping,
                "order_status": "SETTLED",
                "order_time": datetime(2026, 12, day.day, hh, mm, ss),
                "currency": cfg["currency"],
            }

            bank = None
            if anomaly != "no_payout":
                received = net if anomaly != "payout_short" else (net - PAYOUT_SHORT[oid]).quantize(CENT)
                bank = {
                    "order_no": oid,
                    "payout_date": day + timedelta(days=rng.randint(1, 3)),
                    "received_amount": received,
                    "currency": cfg["currency"],
                    "channel": rng.choice(CHANNELS[platform]),
                }

            if anomaly == "refund":
                erp["order_status"] = "REFUNDED"
            elif anomaly == "missing_erp":
                erp = None
            elif anomaly == "amount_mismatch":
                erp["sale_amount"] = (gross - Decimal("20.00")).quantize(CENT)

            orders.append({
                "platform": platform, "store": store_code, "store_name": store_name,
                "order_no": oid, "day": day, "sku": sku, "qty": qty,
                "gross": gross, "commission": commission, "promo": promo, "refund": refund,
                "net": net, "currency": cfg["currency"], "anomaly": anomaly,
                "hh": hh, "mm": mm, "ss": ss,
            })
            if erp is not None:
                erps.append(erp)
            if bank is not None:
                banks.append(bank)

    # ERP 有单、平台账单无结算（ERP_ONLY 埋点）
    erps.append({
        "order_no": "TM-9001", "platform": "TMALL", "store": "天猫旗舰店", "sku": "LENS-50F18", "qty": 1,
        "sale_amount": Decimal("1999.00"), "cost_amount": Decimal("1580.00"),
        "shipping_cost": Decimal("15.00"), "order_status": "SETTLED",
        "order_time": datetime(2026, 12, 16, 14, 5, 0), "currency": "CNY",
    })
    return orders, erps, banks


def _fmt_cny(v: Decimal) -> str:
    return f"¥{v:,.2f}"


def _fmt_usd(v: Decimal) -> str:
    return f"${v:,.2f}"


def _statement_rows(orders: list[dict], rng: random.Random) -> dict[str, list[dict]]:
    rows: dict[str, list[dict]] = {"tmall": [], "douyin": [], "amazon": []}
    for o in sorted(orders, key=lambda x: (x["day"], x["order_no"])):
        p, oid = o["platform"], o["order_no"]
        if p == "tmall":
            no = oid
            r = rng.random()
            if r < 0.14:
                no = oid.lower()           # 小写订单号
            elif r < 0.24:
                no = oid + " "             # 行尾空格
            currency = "RMB" if rng.random() < 0.12 else "CNY"   # 币种别名
            row = {
                "order_no": no, "store": o["store_name"], "statement_date": o["day"].strftime("%Y/%m/%d"), "sku": o["sku"],
                "qty": str(o["qty"]), "gross_amount": _fmt_cny(o["gross"]),
                "commission": _fmt_cny(o["commission"]), "promo_fee": _fmt_cny(o["promo"]),
                "refund_amount": _fmt_cny(o["refund"]), "currency": currency,
            }
        elif p == "douyin":
            promo = "" if (o["promo"] == 0 and rng.random() < 0.5) else f"{o['promo']:,.2f}"
            row = {
                "order_no": oid, "store": o["store_name"],
                "statement_date": f"{o['day']:%Y-%m-%d} {o['hh']:02d}:{o['mm']:02d}:{o['ss']:02d}",
                "sku": o["sku"], "qty": str(o["qty"]), "gross_amount": f"{o['gross']:,.2f}",
                "commission": f"{o['commission']:,.2f}", "promo_fee": promo,
                "refund_amount": f"{o['refund']:,.2f}", "currency": "CNY",
            }
        else:
            d = o["day"].strftime("%m/%d/%Y") if rng.random() < 0.5 else o["day"].strftime("%Y-%m-%d")
            row = {
                "order_no": oid, "store": o["store_name"], "statement_date": d, "sku": o["sku"], "qty": str(o["qty"]),
                "gross_amount": _fmt_usd(o["gross"]), "commission": _fmt_usd(o["commission"]),
                "promo_fee": _fmt_usd(o["promo"]), "refund_amount": _fmt_usd(o["refund"]),
                "currency": "usd",
            }
        rows[p].append(row)
        if o["anomaly"] == "dup":
            rows[p].append(dict(row))      # 重复结算：同一订单再出现一行（金额相同）

    # 脏数据（会被清洗拒收）
    rows["tmall"].append({
        "order_no": "TM-9101", "store": "天猫旗舰店", "statement_date": "2026/12/14", "sku": "GIMBAL-S1", "qty": "0",
        "gross_amount": "¥1,299.00", "commission": "¥64.95", "promo_fee": "¥0.00",
        "refund_amount": "¥0.00", "currency": "CNY",
    })
    rows["douyin"].append({
        "order_no": "DY-9201", "store": "抖音官方旗舰店", "statement_date": "2026-12-15 10:22:31", "sku": "TRI-CF1", "qty": "1",
        "gross_amount": "-", "commission": "", "promo_fee": "",
        "refund_amount": "", "currency": "CNY",
    })
    return rows


def _erp_rows(erps: list[dict]) -> list[dict]:
    out = []
    for e in sorted(erps, key=lambda x: x["order_no"]):
        out.append({
            "order_no": e["order_no"], "platform": e["platform"], "store": e["store"], "sku": e["sku"], "qty": str(e["qty"]),
            "sale_amount": f"{e['sale_amount']:.2f}", "cost_amount": f"{e['cost_amount']:.2f}",
            "shipping_cost": f"{e['shipping_cost']:.2f}", "order_status": e["order_status"],
            "order_time": e["order_time"].strftime("%Y-%m-%d %H:%M:%S"), "currency": e["currency"],
        })
    return out


def _bank_rows(banks: list[dict]) -> list[dict]:
    out = []
    for b in sorted(banks, key=lambda x: (x["payout_date"], x["order_no"])):
        out.append({
            "payout_date": b["payout_date"].isoformat(), "order_no": b["order_no"],
            "received_amount": f"{b['received_amount']:.2f}", "currency": b["currency"],
            "channel": b["channel"],
        })
    return out


def _write_csv(path: Path, header: list[str], rows: list[dict]) -> None:
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=header, extrasaction="ignore")
        writer.writeheader()
        for r in rows:
            writer.writerow(r)


def generate_all(force: bool = False) -> dict:
    """生成 5 个原始 CSV；默认已存在则跳过。返回各文件行数。"""
    out = db.raw_dir()
    names = ["statements_tmall.csv", "statements_douyin.csv", "statements_amazon.csv",
             "erp_orders.csv", "bank_settlements.csv"]
    if not force and all((out / n).exists() for n in names):
        return {"skipped": True}

    rng = random.Random(SEED)
    orders, erps, banks = _build_orders(rng)
    statements = _statement_rows(orders, rng)
    erp_rows = _erp_rows(erps)
    bank_rows = _bank_rows(banks)

    counts = {}
    for p in ("tmall", "douyin", "amazon"):
        _write_csv(out / f"statements_{p}.csv", STATEMENT_HEADER, statements[p])
        counts[f"statements_{p}"] = len(statements[p])
    _write_csv(out / "erp_orders.csv", ERP_HEADER, erp_rows)
    counts["erp_orders"] = len(erp_rows)
    _write_csv(out / "bank_settlements.csv", BANK_HEADER, bank_rows)
    counts["bank_settlements"] = len(bank_rows)
    return counts


def ensure_raw() -> dict:
    """无原始文件时生成（冷启动 / 首次运行用）。"""
    out = db.raw_dir()
    names = ["statements_tmall.csv", "statements_douyin.csv", "statements_amazon.csv",
             "erp_orders.csv", "bank_settlements.csv"]
    if all((out / n).exists() for n in names):
        return {"generated": False}
    res = generate_all(force=True)
    res["generated"] = True
    return res


if __name__ == "__main__":
    print(generate_all(force=True))
