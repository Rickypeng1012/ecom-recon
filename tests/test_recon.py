"""对账口径与埋点断言：16 笔差异 / 类型分布 / 幂等重跑 / 一致率 / API。

运行：pytest -q （每个用例使用独立临时目录，互不影响，也不会写脏 ./data）
"""
from __future__ import annotations


def _bootstrap(tmp_path, monkeypatch):
    monkeypatch.setenv("RECON_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("LLM_API_KEY", "")  # 强制规则引擎路径，测试不依赖外网
    from app import db, etl, seed

    db.init_db()
    seed.generate_all(force=True)
    return db, seed, etl


def test_etl_counts_and_diff_types(tmp_path, monkeypatch):
    db, _seed, etl = _bootstrap(tmp_path, monkeypatch)
    res = etl.run_etl(trigger="test")
    assert res["raw_rows"] == 87
    assert res["clean_rows"] == 85
    assert res["rejected_rows"] == 2
    assert res["dup_rows"] == 3
    assert res["diff_count"] == 16
    assert res["orders"] == 82
    assert res["matched_orders"] == 67

    conn = db.get_conn()
    try:
        counts = {r[0]: r[1] for r in conn.execute(
            "SELECT diff_type, COUNT(*) FROM recon_diffs WHERE run_id = ? GROUP BY diff_type", (res["run_id"],)
        )}
        assert counts == {
            "DUPLICATE_SETTLEMENT": 3,
            "REFUND_STILL_SETTLED": 3,
            "MISSING_IN_ERP": 2,
            "AMOUNT_MISMATCH": 1,
            "MISSING_PAYOUT": 3,
            "PAYOUT_MISMATCH": 3,
            "ERP_ONLY": 1,
        }
        # 规则兜底后每条差异都有归因
        empty = conn.execute(
            "SELECT COUNT(*) FROM recon_diffs WHERE run_id = ? AND (ai_category IS NULL OR ai_category = '')",
            (res["run_id"],),
        ).fetchone()[0]
        assert empty == 0
        # 清洗质量：币种已归一、订单号已大写、无货币符号残留
        bad = conn.execute(
            "SELECT COUNT(*) FROM clean_statements WHERE run_id = ? AND (currency NOT IN ('CNY','USD') OR order_no <> UPPER(TRIM(order_no)))",
            (res["run_id"],),
        ).fetchone()[0]
        assert bad == 0
    finally:
        conn.close()


def test_diff_amount_rules(tmp_path, monkeypatch):
    db, _seed, etl = _bootstrap(tmp_path, monkeypatch)
    res = etl.run_etl(trigger="test")
    conn = db.get_conn()
    try:
        # 重复结算：TM-1003 差异金额 = 单行净结算
        row = conn.execute(
            """SELECT d.diff_amount, d.statement_amount, s.net_settlement, d.currency
               FROM recon_diffs d
               JOIN clean_statements s ON s.run_id = d.run_id AND s.order_no = d.order_no AND s.dup_rank = 1
               WHERE d.run_id = ? AND d.order_no = 'TM-1003'""",
            (res["run_id"],),
        ).fetchone()
        assert row is not None
        assert abs(row["diff_amount"] - row["net_settlement"]) < 0.005
        assert abs(row["statement_amount"] - 2 * row["net_settlement"]) < 0.005

        # 回款少打：AM-3008 差 1.20 USD → 8.52 CNY
        row = conn.execute(
            "SELECT diff_amount, currency, diff_amount_cny FROM recon_diffs WHERE run_id = ? AND order_no = 'AM-3008'",
            (res["run_id"],),
        ).fetchone()
        assert row["currency"] == "USD"
        assert abs(row["diff_amount"] - 1.20) < 0.005
        assert abs(row["diff_amount_cny"] - 8.52) < 0.005

        # 金额不符：TM-1025 差 20.00
        row = conn.execute(
            "SELECT diff_amount FROM recon_diffs WHERE run_id = ? AND order_no = 'TM-1025'", (res["run_id"],)
        ).fetchone()
        assert abs(row["diff_amount"] - 20.00) < 0.005

        # ERP 有单、平台无结算
        row = conn.execute(
            "SELECT diff_type FROM recon_diffs WHERE run_id = ? AND order_no = 'TM-9001'", (res["run_id"],)
        ).fetchone()
        assert row["diff_type"] == "ERP_ONLY"
    finally:
        conn.close()


def test_match_rate_and_metrics(tmp_path, monkeypatch):
    db, _seed, etl = _bootstrap(tmp_path, monkeypatch)
    res = etl.run_etl(trigger="test")
    conn = db.get_conn()
    try:
        rows = {r["platform"]: dict(r) for r in conn.execute(
            "SELECT * FROM platform_metrics WHERE run_id = ?", (res["run_id"],)
        )}
        assert set(rows) == {"tmall", "douyin", "amazon"}
        assert rows["tmall"]["orders"] == 34
        assert rows["douyin"]["orders"] == 28
        assert rows["amazon"]["orders"] == 20
        total_orders = sum(r["orders"] for r in rows.values())
        total_matched = sum(round(r["orders"] * r["match_rate"]) for r in rows.values())
        assert total_orders == 82
        assert total_matched == 67
        assert abs(res["matched_orders"] / res["orders"] - 67 / 82) < 1e-9
        for p in rows.values():
            assert abs(p["gross_profit"] - (p["net_settlement"] - p["cost_amount"])) < 0.02
            assert 0 < p["match_rate"] <= 1
    finally:
        conn.close()


def test_rerun_is_idempotent(tmp_path, monkeypatch):
    db, _seed, etl = _bootstrap(tmp_path, monkeypatch)
    r1 = etl.run_etl(trigger="test")
    r2 = etl.run_etl(trigger="test")
    assert r1["seq"] == 1 and r2["seq"] == 2
    assert r1["diff_count"] == r2["diff_count"] == 16
    assert r1["diff_amount_cny"] == r2["diff_amount_cny"]
    conn = db.get_conn()
    try:
        assert conn.execute("SELECT COUNT(*) FROM recon_diffs").fetchone()[0] == 16  # 全量替换，不叠加旧差异
        assert conn.execute("SELECT COUNT(*) FROM recon_diffs WHERE run_id = ?", (r2["run_id"],)).fetchone()[0] == 16
        assert conn.execute("SELECT COUNT(*) FROM etl_runs").fetchone()[0] == 2
        # 审计表：每次规则归因占位各一条
        assert conn.execute("SELECT COUNT(*) FROM ai_runs WHERE run_id = ?", (r2["run_id"],)).fetchone()[0] == 1
    finally:
        conn.close()


def test_api_endpoints(tmp_path, monkeypatch):
    _bootstrap(tmp_path, monkeypatch)
    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as client:  # 触发 lifespan：自动 seed + ETL（规则归因）
        assert client.get("/healthz").json()["status"] == "ok"

        ov = client.get("/api/overview").json()
        assert ov["kpi"]["diff_count"] == 16
        assert ov["kpi"]["raw_rows"] == 87 and ov["kpi"]["clean_rows"] == 85
        assert len(ov["diff_types"]) == 7
        assert len(ov["rejects"]) == 2
        assert ov["ai"]["llm_rows"] == 0 and ov["ai"]["rule_rows"] == 16

        assert client.get("/api/diffs", params={"diff_type": "PAYOUT_MISMATCH"}).json()["count"] == 3
        assert client.get("/api/diffs", params={"platform": "amazon"}).json()["count"] == 5
        assert client.get("/api/diffs").json()["count"] == 16

        csv_resp = client.get("/api/diffs/export.csv")
        assert csv_resp.status_code == 200
        assert len(csv_resp.text.strip().splitlines()) == 17  # 表头 + 16 行

        wh = client.post("/api/webhook/n8n", json={"event": "etl.run", "source": "n8n"}).json()
        assert wh["ok"] and wh["event"] == "etl.run" and wh["run"]["diff_count"] == 16

        ai_resp = client.post("/api/ai/attribute").json()
        assert ai_resp["ai"]["mode"] == "rule"  # 无 Key 自动降级

        sql = client.get("/api/sql").json()
        assert len(sql["items"]) == 4
        assert "ROW_NUMBER" in sql["items"][0]["sql"]
        assert "LEFT JOIN" in sql["items"][2]["sql"]

        runs = client.get("/api/runs").json()
        assert runs["count"] >= 1 and len(runs["items"][0]["steps"]) == 5
