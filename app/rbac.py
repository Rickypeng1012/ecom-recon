"""轻量 RBAC：演示态角色（不登录，前端顶栏切换，请求头 X-Role 传递）+ 服务端权限校验 + 审计事件。

设计取舍（面试可讲）：
- 演示环境用「角色切换」替代表单登录，但权限校验在服务端做（403），前端只做按钮置灰与提示；
- 角色 → 权限点 两层模型（user-role-permission 的简化），关键动作按职责分离：忽略差异仅主管、导入账单仅主管；
- 每个写操作写 audit_events（谁 / 什么角色 / 何时 / 对哪个对象 / 从什么状态到什么状态），生产落独立审计库。
"""
from __future__ import annotations

from datetime import datetime

from fastapi import Header, HTTPException

ROLES: dict[str, dict] = {
    "lead": {"label": "财务主管", "person": "林琳", "avatar": "林", "desc": "全部权限：确认 / 忽略差异、重跑 ETL、导出、导入账单"},
    "specialist": {"label": "财务专员", "person": "周舟", "avatar": "周", "desc": "确认 / 处理差异、重跑 ETL、导出；忽略差异需主管审批"},
    "ops": {"label": "运营专员", "person": "陈默", "avatar": "陈", "desc": "只读：可看驾驶舱、差异、结算单、AI 助手；不可修改或导出"},
    "auditor": {"label": "只读审计", "person": "沈岚", "avatar": "沈", "desc": "只读 + 可导出；不可做任何写操作"},
}

PERM_LABELS: dict[str, str] = {
    "review_confirm": "确认差异",
    "review_ignore": "忽略差异",
    "review_processing": "标记处理中",
    "review_reset": "重置为待处理",
    "etl_run": "重新抽取 / 核算",
    "ai_run": "重跑 AI 归因",
    "export": "导出差异 CSV",
    "upload": "导入平台账单",
}

PERMS: dict[str, set[str]] = {
    "lead": {"review_confirm", "review_ignore", "review_processing", "review_reset", "etl_run", "ai_run", "export", "upload"},
    "specialist": {"review_confirm", "review_processing", "review_reset", "etl_run", "ai_run", "export"},
    "ops": set(),
    "auditor": {"export"},
}

# 人工确认状态 → 需要的权限点
REVIEW_PERMS = {
    "confirmed": "review_confirm",
    "ignored": "review_ignore",
    "processing": "review_processing",
    "open": "review_reset",
}


def normalize_role(role: str | None) -> str:
    return role if role in ROLES else "lead"


def can(role: str, perm: str) -> bool:
    return perm in PERMS.get(normalize_role(role), set())


def role_info(role: str | None) -> dict:
    rid = normalize_role(role)
    info = ROLES[rid]
    return {
        "id": rid, "label": info["label"], "person": info["person"], "avatar": info["avatar"],
        "desc": info["desc"], "perms": sorted(PERMS[rid]),
    }


def roles_payload() -> dict:
    return {
        "current": None,
        "roles": [role_info(k) for k in ROLES],
        "perm_labels": PERM_LABELS,
        "all_perms": list(PERM_LABELS.keys()),
        "matrix": {k: sorted(PERMS[k]) for k in ROLES},
    }


def require(perm: str):
    """FastAPI 依赖：读取请求头 X-Role，校验权限点，不通过直接 403。"""

    def dep(x_role: str | None = Header(default=None, alias="X-Role")) -> str:
        rid = normalize_role(x_role)
        if perm not in PERMS[rid]:
            raise HTTPException(
                status_code=403,
                detail=f"当前角色「{ROLES[rid]['label']}」无权执行「{PERM_LABELS.get(perm, perm)}」；请在右上角切换角色（如财务主管）后重试",
            )
        return rid

    return dep


def audit(conn, role: str, action: str, target: str = "", detail: str = "",
          from_state: str | None = None, to_state: str | None = None,
          actor: str | None = None) -> None:
    """写一条审计事件（调用方负责 commit）。"""
    rid = normalize_role(role)
    name = actor or (ROLES[rid]["person"] + "（" + ROLES[rid]["label"] + "）" if role in ROLES else str(role))
    conn.execute(
        "INSERT INTO audit_events (ts, role, actor, action, target, detail, from_state, to_state) VALUES (?,?,?,?,?,?,?,?)",
        (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), rid if role in ROLES else role, name, action,
         target or "", detail or "", from_state, to_state),
    )
