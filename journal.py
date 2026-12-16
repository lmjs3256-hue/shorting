"""本机账本：开仓快照、平仓结果、盈亏采样。不保存密钥。"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent / "data" / "ledger.sqlite"


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS entries (
            side TEXT NOT NULL,
            netuid INTEGER NOT NULL,
            opened_at TEXT NOT NULL,
            snapshot TEXT NOT NULL,
            PRIMARY KEY (side, netuid)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS actions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            action TEXT NOT NULL,
            side TEXT NOT NULL,
            netuid INTEGER NOT NULL,
            success INTEGER NOT NULL,
            extrinsic_id TEXT,
            detail TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            pnl_tao TEXT NOT NULL
        )
        """
    )
    _migrate(conn)
    return conn


def _migrate(conn: sqlite3.Connection) -> None:
    entry_cols = {row[1] for row in conn.execute("PRAGMA table_info(entries)")}
    if "network" not in entry_cols:
        conn.execute("ALTER TABLE entries RENAME TO entries_old")
        conn.execute(
            """
            CREATE TABLE entries (
                network TEXT NOT NULL,
                side TEXT NOT NULL,
                netuid INTEGER NOT NULL,
                opened_at TEXT NOT NULL,
                snapshot TEXT NOT NULL,
                PRIMARY KEY (network, side, netuid)
            )
            """
        )
        conn.execute(
            "INSERT INTO entries SELECT 'test', side, netuid, opened_at, snapshot FROM entries_old"
        )
        conn.execute("DROP TABLE entries_old")
    action_cols = {row[1] for row in conn.execute("PRAGMA table_info(actions)")}
    if "network" not in action_cols:
        conn.execute("ALTER TABLE actions ADD COLUMN network TEXT NOT NULL DEFAULT 'test'")
    sample_cols = {row[1] for row in conn.execute("PRAGMA table_info(samples)")}
    if "network" not in sample_cols:
        conn.execute("ALTER TABLE samples ADD COLUMN network TEXT NOT NULL DEFAULT 'test'")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def remember_open(network: str, side: str, netuid: int, snapshot: dict) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO entries (network, side, netuid, opened_at, snapshot)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(network, side, netuid) DO UPDATE SET
                opened_at = excluded.opened_at,
                snapshot = excluded.snapshot
            """,
            (network, side, netuid, _now(), json.dumps(snapshot, ensure_ascii=False)),
        )


def entry(network: str, side: str, netuid: int) -> dict | None:
    with _connect() as conn:
        row = conn.execute(
            "SELECT opened_at, snapshot FROM entries WHERE network = ? AND side = ? AND netuid = ?",
            (network, side, netuid),
        ).fetchone()
    if row is None:
        return None
    return {"opened_at": row["opened_at"], **json.loads(row["snapshot"])}


def forget(network: str, side: str, netuid: int) -> None:
    with _connect() as conn:
        conn.execute(
            "DELETE FROM entries WHERE network = ? AND side = ? AND netuid = ?",
            (network, side, netuid),
        )


def record_action(
    network: str,
    action: str,
    side: str,
    netuid: int,
    *,
    success: bool,
    extrinsic_id: str | None,
    detail: dict,
) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO actions (ts, network, action, side, netuid, success, extrinsic_id, detail)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _now(),
                network,
                action,
                side,
                netuid,
                1 if success else 0,
                extrinsic_id,
                json.dumps(detail, ensure_ascii=False),
            ),
        )


def history(network: str, limit: int = 30) -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT ts, action, side, netuid, success, extrinsic_id, detail
            FROM actions WHERE network = ? ORDER BY id DESC LIMIT ?
            """,
            (network, limit),
        ).fetchall()
    items = []
    for row in rows:
        items.append(
            {
                "ts": row["ts"],
                "action": row["action"],
                "side": row["side"],
                "netuid": row["netuid"],
                "success": bool(row["success"]),
                "extrinsic_id": row["extrinsic_id"],
                "detail": json.loads(row["detail"]),
            }
        )
    return items


def sample(network: str, pnl_tao: str) -> None:
    with _connect() as conn:
        conn.execute(
            "INSERT INTO samples (ts, pnl_tao, network) VALUES (?, ?, ?)",
            (_now(), pnl_tao, network),
        )
        conn.execute(
            """
            DELETE FROM samples WHERE network = ? AND id NOT IN (
                SELECT id FROM samples WHERE network = ? ORDER BY id DESC LIMIT 240
            )
            """,
            (network, network),
        )


def samples(network: str) -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT ts, pnl_tao FROM samples WHERE network = ? ORDER BY id",
            (network,),
        ).fetchall()
    return [{"ts": row["ts"], "pnl_tao": row["pnl_tao"]} for row in rows]
