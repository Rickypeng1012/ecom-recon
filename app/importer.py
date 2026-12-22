"""平台账单导入（增量批次）：上传 CSV（中文 / 英文表头自动映射）→ 规范化为统一列格式，追加到 raw/statements_{platform}.csv → 重跑 ETL。

设计取舍（面试可讲）：
- 采用「追加批次」的 ODS 落地方式（append-only），新批次与历史账单并存在原始层，重跑去重规则会把重复导入标成重复结算；
- 原始值原样保留（¥、千分位、大小写、币种别名都进 ODS，让清洗环节处理），体现「原始层不动数据」；
- 覆盖前自动备份第一份原始文件，可一键「恢复演示数据」；
- 编码：UTF-8(BOM) / GBK 自动识别；分隔符：逗号 / 制表符 / 分号自动识别。
"""
from __future__ import annotations

import csv
import io
import re
import shutil

from app import db, seed

CANONICAL = ["order_no", "store", "statement_date", "sku", "qty", "gross_amount",
             "commission", "promo_fee", "refund_amount", "currency"]
REQUIRED = ("order_no", "gross_amount")

HEADER_ALIASES: dict[str, list[str]] = {
    "order_no": ["order_no", "orderno", "订单号", "订单编号", "子订单编号", "订单id", "orderid", "order id"],
    "store": ["store", "店铺", "店铺名称", "门店", "店铺名"],
    "statement_date": ["statement_date", "结算日期", "结算时间", "账单日期", "日期", "date"],
    "sku": ["sku", "商品编码", "商家编码", "sku编码", "商品id", "商品编号"],
    "qty": ["qty", "数量", "商品数量", "件数"],
    "gross_amount": ["gross_amount", "成交金额", "商品金额", "订单金额", "买家实付", "实付金额", "amount"],
    "commission": ["commission", "佣金", "平台佣金", "佣金金额", "技术服务费", "fee"],
    "promo_fee": ["promo_fee", "推广费", "推广", "广告费", "营销费", "推广金额"],
    "refund_amount": ["refund_amount", "退款", "退款金额"],
    "currency": ["currency", "币种", "货币"],
}

PLATFORM_DEFAULTS: dict[str, dict[str, str]] = {
    "tmall": {"store": "天猫旗舰店", "currency": "CNY"},
    "douyin": {"store": "抖音官方旗舰店", "currency": "CNY"},
    "amazon": {"store": "Amazon 北美店", "currency": "USD"},
}
FALLBACK_DEFAULTS = {"statement_date": "2026-12-18", "sku": "UNMAPPED", "qty": "1", "commission": "0",
                     "promo_fee": "0", "refund_amount": "0"}
MAX_ROWS = 3000
MAX_BYTES = 1_000_000

PLATFORM_LABELS = {"tmall": "天猫", "douyin": "抖音", "amazon": "亚马逊"}


def _norm_header(h: str) -> str:
    s = str(h or "").replace("\ufeff", "").strip().lower()
    s = re.sub(r"[（(].*?[)）]", "", s)          # 去掉「成交金额(元)」里的单位
    s = re.sub(r"[\s\-_]+", "", s)               # 去空格/下划线/连字符
    return s


def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gbk", "gb18030"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _dialect(text: str) -> csv.Dialect | type[csv.Dialect]:
    try:
        return csv.Sniffer().sniff(text[:4096], delimiters=",\t;")
    except csv.Error:
        return csv.excel


def detect_mapping(headers: list[str]) -> dict[str, str]:
    """把上传文件的表头映射到规范字段名（先精确、后去格式归一）。"""
    normed = {_norm_header(h): h for h in headers if h}
    mapping: dict[str, str] = {}
    for canon, aliases in HEADER_ALIASES.items():
        for a in aliases:
            key = _norm_header(a)
            if key in normed and normed[key] not in mapping.values():
                mapping[canon] = normed[key]
                break
    return mapping


def import_statement(platform: str, filename: str, data: bytes) -> dict:
    platform = (platform or "").strip().lower()
    if platform not in PLATFORM_DEFAULTS:
        raise ValueError("platform 必须是 tmall / douyin / amazon")
    if not data:
        raise ValueError("上传的文件是空的")
    if len(data) > MAX_BYTES:
        raise ValueError("演示环境单个文件不超过 1MB")

    text = _decode(data)
    reader = csv.DictReader(io.StringIO(text), dialect=_dialect(text))
    headers = [h for h in (reader.fieldnames or []) if h]
    if not headers:
        raise ValueError("没有识别到表头，请上传带表头的 CSV")
    mapping = detect_mapping(headers)
    missing = [c for c in REQUIRED if c not in mapping]
    if missing:
        cn = {"order_no": "订单号", "gross_amount": "成交金额"}
        raise ValueError("未识别到必需列：" + "、".join(cn[c] for c in missing) +
                         "。识别到的表头：" + " / ".join(headers[:12]))

    defaults = dict(FALLBACK_DEFAULTS)
    defaults.update(PLATFORM_DEFAULTS[platform])
    rows: list[dict[str, str]] = []
    for raw in reader:
        if not any(str(v or "").strip() for v in raw.values()):
            continue
        out = {}
        for canon in CANONICAL:
            h = mapping.get(canon)
            v_raw = str(raw.get(h) if h else "" or "")
            if v_raw.strip() == "" and canon in defaults:
                out[canon] = defaults[canon]
            else:
                out[canon] = v_raw if v_raw.strip() != "" else ""
        rows.append(out)
    if not rows:
        raise ValueError("文件里没有数据行")
    if len(rows) > MAX_ROWS:
        raise ValueError(f"演示环境单次最多导入 {MAX_ROWS} 行（当前 {len(rows)} 行）")

    raw_dir = db.raw_dir()
    target = raw_dir / f"statements_{platform}.csv"
    backup_dir = db.data_dir() / "backup"
    backup_dir.mkdir(parents=True, exist_ok=True)
    backup = backup_dir / f"statements_{platform}.orig.csv"
    if target.exists() and not backup.exists():
        shutil.copy2(target, backup)          # 只在第一次追加前备份演示数据

    # 追加批次：历史行保留，新批次接在文件尾部（统一列格式）
    exists = target.exists()
    with open(target, "a" if exists else "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=CANONICAL)
        if not exists:
            writer.writeheader()
        for r in rows:
            writer.writerow(r)

    return {
        "platform": platform, "platform_label": PLATFORM_LABELS[platform],
        "file": filename or "upload.csv", "rows": len(rows), "mode": "append",
        "mapped": {c: mapping.get(c) or "(默认)" for c in CANONICAL},
        "skipped_columns": [h for h in headers if h not in mapping.values()],
    }


def has_backup() -> bool:
    bdir = db.data_dir() / "backup"
    return any((bdir / f"statements_{p}.orig.csv").exists() for p in PLATFORM_DEFAULTS)


def reset_demo_data() -> dict:
    """恢复演示数据：把备份的原始账单放回 raw/，删掉备份，返回恢复了哪些平台。"""
    raw_dir = db.raw_dir()
    backup_dir = db.data_dir() / "backup"
    restored = []
    for p in PLATFORM_DEFAULTS:
        backup = backup_dir / f"statements_{p}.orig.csv"
        if backup.exists():
            shutil.copy2(backup, raw_dir / f"statements_{p}.csv")
            backup.unlink()
            restored.append(p)
    seed.ensure_raw()   # 任何缺失的文件（例如上传后没有备份的）由 seed 重新生成
    return {"restored": restored}


SAMPLE_HEADERS = ["订单号", "店铺", "结算日期", "商品编码", "数量", "成交金额", "佣金", "推广费", "退款金额", "币种"]


def sample_csv(platform: str = "tmall") -> str:
    """给用户下载的示例账单（真实平台导出的中文表头 + 脏格式 + 一行非法数据）。"""
    platform = platform if platform in PLATFORM_DEFAULTS else "tmall"
    store = PLATFORM_DEFAULTS[platform]["store"]
    cur = PLATFORM_DEFAULTS[platform]["currency"]
    prefix = {"tmall": "TM", "douyin": "DY", "amazon": "AM"}[platform]

    def money(v: float) -> str:
        return (f"${v:,.2f}" if cur == "USD" else f"¥{v:,.2f}")

    rows = [
        [f"{prefix}-8001  ", store, "2026/12/19", "CAM-A7M4", "1", money(15999), money(799.95), money(160), money(0), "RMB" if cur == "CNY" else "usd"],
        [f"{prefix}-8002", store, "2026/12/19", "LENS-50F18", "2", money(3998), money(199.90), money(0), money(0), cur],
        [f"{(prefix + '-8003').lower()}", store, "2026/12/20", "GIMBAL-S1", "1", money(1299), money(64.95), "", "", cur],
        [f"{prefix}-8004", store, "2026/12/20", "TRI-CF1", "0", money(899), money(44.95), money(0), money(0), cur],   # qty=0 → 会被拒收
    ]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(SAMPLE_HEADERS)
    w.writerows(rows)
    return buf.getvalue()
