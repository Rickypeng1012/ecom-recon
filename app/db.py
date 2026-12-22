"""SQLite 访问层：路径解析（支持 RECON_DATA_DIR 覆盖，便于测试）、建表、查询助手。"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

# 固定汇率表：差异金额(CNY) = 原币金额 × FX
FX = {"CNY": 1.0, "USD": 7.10}


def data_dir() -> Path:
    """数据目录：默认 ./data，可用环境变量 RECON_DATA_DIR 覆盖（测试用临时目录）。"""
    p = Path(os.getenv("RECON_DATA_DIR", "data"))
    p.mkdir(parents=True, exist_ok=True)
    return p


def raw_dir() -> Path:
    p = data_dir() / "raw"
    p.mkdir(parents=True, exist_ok=True)
    return p


def db_path() -> Path:
    return data_dir() / "recon.db"


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(db_path(), timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS etl_runs (
    run_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT,
    finished_at TEXT,
    duration_ms INTEGER,
    raw_rows INTEGER DEFAULT 0,
    clean_rows INTEGER DEFAULT 0,
    rejected_rows INTEGER DEFAULT 0,
    dup_rows INTEGER DEFAULT 0,
    matched_orders INTEGER DEFAULT 0,
    diff_count INTEGER DEFAULT 0,
    diff_amount_cny REAL DEFAULT 0,
    gmv REAL DEFAULT 0,
    net_settlement REAL DEFAULT 0,
    steps_json TEXT,
    error TEXT
);

-- ODS：原始落地（保留 raw_json 与来源行号）
CREATE TABLE IF NOT EXISTS raw_statement (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    source_file TEXT,
    row_no INTEGER,
    order_no TEXT,
    store TEXT,
    statement_date TEXT,
    sku TEXT,
    qty TEXT,
    gross_amount TEXT,
    commission TEXT,
    promo_fee TEXT,
    refund_amount TEXT,
    currency TEXT,
    raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_raw_run ON raw_statement(run_id);

-- ODS：校验拒收
CREATE TABLE IF NOT EXISTS raw_rejects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    source_file TEXT,
    row_no INTEGER,
    reason TEXT,
    raw_json TEXT
);

-- DWD：清洗去重后的账单
CREATE TABLE IF NOT EXISTS clean_statements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    store TEXT,
    order_no TEXT NOT NULL,
    statement_date TEXT,
    sku TEXT,
    qty INTEGER,
    gross_amount REAL,
    commission REAL,
    promo_fee REAL,
    refund_amount REAL,
    net_settlement REAL,
    currency TEXT,
    is_duplicate INTEGER DEFAULT 0,
    dup_rank INTEGER DEFAULT 1,
    row_no INTEGER
);
CREATE INDEX IF NOT EXISTS idx_clean_run ON clean_statements(run_id, platform, order_no);

-- DWD：ERP 订单 / 银行回款（维表，每次运行全量覆盖）
CREATE TABLE IF NOT EXISTS erp_orders (
    order_no TEXT PRIMARY KEY,
    platform TEXT,
    store TEXT,
    sku TEXT,
    qty INTEGER,
    sale_amount REAL,
    cost_amount REAL,
    shipping_cost REAL,
    order_status TEXT,
    order_time TEXT,
    currency TEXT
);

CREATE TABLE IF NOT EXISTS bank_settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payout_date TEXT,
    order_no TEXT,
    received_amount REAL,
    currency TEXT,
    channel TEXT
);

-- DWS：平台指标（按 run 全量替换）
CREATE TABLE IF NOT EXISTS platform_metrics (
    run_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    orders INTEGER,
    gmv REAL,
    commission REAL,
    promo_fee REAL,
    refund_amount REAL,
    net_settlement REAL,
    cost_amount REAL,
    gross_profit REAL,
    gross_margin REAL,
    diff_count INTEGER,
    diff_amount_cny REAL,
    match_rate REAL,
    PRIMARY KEY (run_id, platform)
);

CREATE TABLE IF NOT EXISTS daily_metrics (
    run_id TEXT NOT NULL,
    date TEXT NOT NULL,
    platform TEXT NOT NULL,
    orders INTEGER,
    gmv REAL,
    net_settlement REAL,
    PRIMARY KEY (run_id, date, platform)
);

-- ADS：对账差异 + AI 归因（按 run 全量替换）
CREATE TABLE IF NOT EXISTS recon_diffs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    order_no TEXT NOT NULL,
    platform TEXT,
    store TEXT,
    diff_type TEXT NOT NULL,
    currency TEXT,
    statement_amount REAL,
    erp_amount REAL,
    received_amount REAL,
    diff_amount REAL,
    diff_amount_cny REAL,
    detail TEXT,
    ai_category TEXT,
    ai_root_cause TEXT,
    ai_action TEXT,
    ai_confidence REAL,
    ai_need_human INTEGER,
    ai_mode TEXT,
    review_status TEXT DEFAULT 'open',
    review_note TEXT,
    reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_diffs_run ON recon_diffs(run_id, diff_type);

-- 元数据：AI 归因审计
CREATE TABLE IF NOT EXISTS ai_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    batch_id TEXT,
    diffs INTEGER,
    model TEXT,
    mode TEXT,
    attempts INTEGER,
    latency_ms INTEGER,
    ok INTEGER,
    error TEXT,
    created_at TEXT
);

-- 元数据：操作审计（谁 / 什么角色 / 何时 / 对哪个对象 / 状态变化）
CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    role TEXT,
    actor TEXT,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT,
    from_state TEXT,
    to_state TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_events(target, id);
"""


def _migrate(conn: sqlite3.Connection) -> None:
    """轻量迁移：老库补字段（人工确认列 + 店铺维度列）。"""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(recon_diffs)")}
    for col, ddl in (
        ("review_status", "TEXT DEFAULT 'open'"),
        ("review_note", "TEXT"),
        ("reviewed_at", "TEXT"),
    ):
        if col not in cols:
            conn.execute(f"ALTER TABLE recon_diffs ADD COLUMN {col} {ddl}")
    for table in ("raw_statement", "clean_statements", "erp_orders", "recon_diffs"):
        tcols = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        if "store" not in tcols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN store TEXT")


def init_db() -> None:
    conn = get_conn()
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)
        _migrate(conn)
        conn.commit()
    finally:
        conn.close()


def rows(conn: sqlite3.Connection, sql: str, params: tuple | dict = ()) -> list[dict]:
    return [dict(r) for r in conn.execute(sql, params).fetchall()]


def one(conn: sqlite3.Connection, sql: str, params: tuple | dict = ()) -> dict | None:
    r = conn.execute(sql, params).fetchone()
    return dict(r) if r is not None else None
