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


def test_order_review_explorer_and_sql_run(tmp_path, monkeypatch):
    _bootstrap(tmp_path, monkeypatch)
    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as client:
        # 订单 360°：重复结算单有 2 行原始 + 2 行清洗（rn=1/2）
        od = client.get("/api/order/TM-1003").json()
        assert od["diff"]["diff_type"] == "DUPLICATE_SETTLEMENT"
        assert len(od["raw"]) == 2 and len(od["clean"]) == 2
        assert od["clean"][0]["dup_rank"] == 1 and od["clean"][1]["dup_rank"] == 2
        assert od["erp"]["order_status"] == "SETTLED" and len(od["banks"]) == 1

        # 漏单：ERP 为空；ERP_ONLY：账单侧为空
        od2 = client.get("/api/order/AM-3005").json()
        assert od2["erp"] is None and len(od2["raw"]) == 1 and len(od2["banks"]) == 1
        od3 = client.get("/api/order/TM-9001").json()
        assert od3["diff"]["diff_type"] == "ERP_ONLY" and od3["raw"] == [] and od3["clean"] == [] and od3["erp"] is not None
        assert client.get("/api/order/NOPE-1").status_code == 404

        # 数据浏览：ODS 保留脏格式，DWD 已归一
        ex = client.get("/api/explorer").json()
        assert ex["counts"] == {"raw": 87, "clean": 85, "rejects": 2, "dup": 3}
        assert any("¥" in (r["gross_amount"] or "") for r in ex["raw"])
        assert all("¥" not in str(r["gross_amount"]) and "¥" not in str(r["commission"]) for r in ex["clean"])
        assert any((r["currency"] or "").lower() == "rmb" or (r["currency"] or "") == "usd" for r in ex["raw"])
        assert all(r["currency"] in ("CNY", "USD") for r in ex["clean"])

        # 人工确认闭环
        r = client.post("/api/diffs/TM-1003/review", json={"status": "confirmed", "note": "已向平台申请冲回"})
        assert r.json()["item"]["review_status"] == "confirmed"
        r = client.post("/api/diffs/DY-2007/review", json={"status": "ignored"})
        assert r.json()["item"]["review_status"] == "ignored"
        ov = client.get("/api/overview").json()
        assert ov["kpi"]["review_confirmed"] == 1 and ov["kpi"]["review_ignored"] == 1
        assert ov["kpi"]["review_open"] == 14 and ov["kpi"]["need_human"] >= 1
        assert client.post("/api/diffs/NOPE/review", json={"status": "confirmed"}).status_code == 404
        assert client.post("/api/diffs/TM-1003/review", json={"status": "bogus"}).status_code == 422

        # SQL 现场执行（白名单只读查询）
        for key, n in (("dedupe", 3), ("erp_only", 1), ("metrics", 3), ("reconcile", 15)):
            res = client.post("/api/sql/run", json={"id": key}).json()
            assert res["row_count"] == n, (key, res["row_count"])
            assert res["columns"] and res["elapsed_ms"] >= 0
        assert client.post("/api/sql/run", json={"id": "drop table"}).status_code == 400

        # 导出含处理状态列
        csv_text = client.get("/api/diffs/export.csv").text
        assert "处理状态" in csv_text and "已确认" in csv_text and "已忽略" in csv_text


def test_v3_pages_statements_and_assistant(tmp_path, monkeypatch):
    _bootstrap(tmp_path, monkeypatch)
    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as client:
        # 多页路由
        for path in ("/", "/recon", "/statements", "/data", "/assistant", "/orders/TM-1003", "/qr"):
            r = client.get(path)
            assert r.status_code == 200 and "text/html" in r.headers["content-type"], path

        # 扫码页：内联 SVG 二维码 + 地址；url 参数必须是 http/https
        qr = client.get("/qr")
        assert "<svg" in qr.text and "http://testserver/" in qr.text
        assert "<svg" in client.get("/qr", params={"url": "https://ecom-recon-demo.onrender.com/"}).text
        assert client.get("/qr", params={"url": "javascript:alert(1)"}).status_code == 400

        # 店铺维度 + 环比
        ov = client.get("/api/overview").json()
        assert len(ov["stores"]) == 5
        assert sum(s["orders"] for s in ov["stores"]) == 82
        assert ov["stores"][0]["gmv"] >= ov["stores"][-1]["gmv"]
        assert ov["kpi"]["gmv_wow"] is not None and ov["promo_date"] == "2026-12-12"
        assert all(d["store"] for d in client.get("/api/diffs").json()["items"])
        assert client.get("/api/diffs", params={"store": ov["stores"][0]["store"]}).json()["count"] == ov["stores"][0]["diff_count"]

        # 结算单：2 周期 × 5 店铺 = 10 张，应结 = 已回款 + 未回款
        st = client.get("/api/statements").json()
        assert len(st["rows"]) == 10
        assert st["summary"]["statements"] == 10 and st["summary"]["store_count"] == 5
        for r in st["rows"]:
            assert abs(r["net_cny"] - (r["received_cny"] + r["unpaid_cny"])) < 0.02
            assert r["status"] in ("已结清", "有差异", "待回款")
        assert abs(sum(r["net_cny"] for r in st["rows"]) - ov["kpi"]["net_settlement"]) < 0.02
        # 结算单差异合计 = 总差异 - ERP_ONLY（不在平台账单侧）
        erp_only = sum(d["diff_amount_cny"] for d in client.get("/api/diffs").json()["items"] if d["diff_type"] == "ERP_ONLY")
        assert abs(st["summary"]["diff_cny"] - (ov["kpi"]["diff_amount_cny"] - erp_only)) < 0.05

        # AI 助手：无 Key 时规则应答同样以 SSE 流式返回
        with client.stream("POST", "/api/assistant/chat", json={"messages": [{"role": "user", "content": "哪个平台差异金额最大？"}]}) as resp:
            assert resp.status_code == 200 and "text/event-stream" in resp.headers["content-type"]
            text, mode = "", None
            for line in resp.iter_lines():
                if not line.startswith("data:"):
                    continue
                import json as _json
                j = _json.loads(line[5:])
                if j.get("delta"):
                    text += j["delta"]
                if j.get("done"):
                    mode = j.get("mode")
        assert mode == "rule" and "天猫" in text and "¥" in text and "差异" in text
        assert client.post("/api/assistant/chat", json={"messages": []}).status_code == 422


def test_rbac_audit_and_upload(tmp_path, monkeypatch):
    _bootstrap(tmp_path, monkeypatch)
    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as client:
        roles = client.get("/api/roles").json()
        assert [r["id"] for r in roles["roles"]] == ["lead", "specialist", "ops", "auditor"]
        assert "review_ignore" in roles["matrix"]["lead"] and "review_ignore" not in roles["matrix"]["specialist"]
        assert roles["matrix"]["ops"] == [] and roles["matrix"]["auditor"] == ["export"]

        # 运营只读：写操作 403，读接口正常
        assert client.post("/api/diffs/TM-1003/review", json={"status": "confirmed"}, headers={"X-Role": "ops"}).status_code == 403
        assert client.post("/api/etl/run", headers={"X-Role": "ops"}).status_code == 403
        assert client.post("/api/ai/attribute", headers={"X-Role": "ops"}).status_code == 403
        assert client.get("/api/diffs/export.csv", headers={"X-Role": "ops"}).status_code == 403
        assert client.get("/api/diffs", headers={"X-Role": "ops"}).status_code == 200
        # 只读审计：可导出、不可写
        assert client.get("/api/diffs/export.csv", headers={"X-Role": "auditor"}).status_code == 200
        assert client.post("/api/diffs/TM-1003/review", json={"status": "ignored"}, headers={"X-Role": "auditor"}).status_code == 403
        # 财务专员：可确认、不可忽略；忽略仅主管
        r = client.post("/api/diffs/TM-1003/review", json={"status": "confirmed"}, headers={"X-Role": "specialist"})
        assert r.status_code == 200 and r.json()["item"]["review_status"] == "confirmed"
        assert client.post("/api/diffs/TM-1003/review", json={"status": "ignored"}, headers={"X-Role": "specialist"}).status_code == 403
        assert client.post("/api/diffs/TM-1003/review", json={"status": "ignored"}, headers={"X-Role": "lead"}).status_code == 200

        # 审计日志：操作人 / 角色 / 状态变化
        au = client.get("/api/audit").json()
        actions = {e["action"] for e in au["items"]}
        assert {"review.confirmed", "review.ignored", "export.csv"} <= actions
        ev = [e for e in au["items"] if e["action"] == "review.ignored"][0]
        assert ev["target"] == "TM-1003" and ev["from_state"] == "confirmed" and ev["to_state"] == "ignored"
        assert "林琳" in ev["actor"]
        # 订单 360 带操作时间线
        od = client.get("/api/order/TM-1003").json()
        assert len(od["events"]) >= 2 and od["events"][0]["action"] == "review.ignored"

        # 上传账单：仅主管；中文表头 + 脏格式自动识别；上传后重算
        sample = client.get("/api/upload/sample", params={"platform": "tmall"}).text
        assert "订单号" in sample and "成交金额" in sample and "¥" in sample
        files = {"file": ("my_tmall.csv", sample.encode("utf-8"), "text/csv")}
        assert client.post("/api/upload/statement", data={"platform": "tmall"}, files=files, headers={"X-Role": "specialist"}).status_code == 403
        r = client.post("/api/upload/statement", data={"platform": "tmall"}, files=files, headers={"X-Role": "lead"})
        assert r.status_code == 200
        js = r.json()
        assert js["import"]["rows"] == 4 and js["run"]["trigger"] == "upload"
        assert js["run"]["raw_rows"] == 87 + 4              # 追加 4 行批次
        assert js["run"]["rejected_rows"] == 2 + 1          # 原有 2 行 + 上传里 qty=0 的 1 行
        diffs = {d["order_no"]: d for d in client.get("/api/diffs").json()["items"]}
        assert diffs["TM-8001"]["diff_type"] == "MISSING_IN_ERP"   # 新订单：平台有、ERP 无
        assert diffs["TM-8002"]["diff_type"] == "MISSING_IN_ERP"
        assert diffs["TM-8003"]["diff_type"] == "MISSING_IN_ERP"   # 小写订单号清洗后仍有效
        assert "TM-8004" not in diffs                         # qty=0 被拒收，不进 DWD
        assert "TM-1003" in diffs and js["run"]["diff_count"] == 16 + 3   # 原有差异保留 + 3 笔新增
        # 上传的脏格式也在 ODS 里原样保留
        ex = client.get("/api/explorer").json()
        row = [x for x in ex["raw"] if str(x["order_no"]).startswith("TM-8001")][0]
        assert row["gross_amount"].startswith("¥") and row["currency"] == "RMB" and row["order_no"].endswith("  ")

        # 恢复演示数据
        r = client.post("/api/upload/reset", headers={"X-Role": "lead"})
        assert r.status_code == 200 and r.json()["run"]["raw_rows"] == 87 and r.json()["run"]["diff_count"] == 16
        assert client.post("/api/upload/reset", headers={"X-Role": "auditor"}).status_code == 403
        assert client.get("/audit").status_code == 200
        # 上传失败信息明确
        bad = {"file": ("bad.csv", "foo,bar\n1,2\n".encode("utf-8"), "text/csv")}
        r = client.post("/api/upload/statement", data={"platform": "tmall"}, files=bad, headers={"X-Role": "lead"})
        assert r.status_code == 400 and "订单号" in r.json()["detail"]
