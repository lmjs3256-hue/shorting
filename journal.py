"""本机账本：开仓快照、平仓结果、盈亏采样。不保存密钥。"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent / "data" / "ledger.sqlite"


@contextmanager
def _connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    # sqlite 的事务上下文只提交或回滚；轮询结束后还要显式释放 Windows 文件句柄。
    with closing(sqlite3.connect(DB_PATH)) as conn, conn:
        _initialize(conn)
        yield conn


def _initialize(conn: sqlite3.Connection) -> None:
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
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
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS closes (
            network TEXT NOT NULL,
            block INTEGER NOT NULL,
            event_index INTEGER NOT NULL,
            closed_at TEXT NOT NULL,
            side TEXT NOT NULL,
            method TEXT NOT NULL,
            netuid INTEGER NOT NULL,
            coldkey TEXT NOT NULL,
            alpha TEXT NOT NULL,
            refund TEXT NOT NULL,
            refund_unit TEXT NOT NULL,
            pnl_tao TEXT,
            close_price TEXT,
            entry_price TEXT,
            PRIMARY KEY (network, block, event_index)
        )
        """
    )
    close_cols = {row[1] for row in conn.execute("PRAGMA table_info(closes)")}
    if "pnl_tao" not in close_cols:
        conn.execute("ALTER TABLE closes ADD COLUMN pnl_tao TEXT")
    if "close_price" not in close_cols:
        conn.execute("ALTER TABLE closes ADD COLUMN close_price TEXT")
    if "entry_price" not in close_cols:
        conn.execute("ALTER TABLE closes ADD COLUMN entry_price TEXT")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS short_opens (
            network TEXT NOT NULL,
            block INTEGER NOT NULL,
            event_index INTEGER NOT NULL,
            coldkey TEXT NOT NULL,
            netuid INTEGER NOT NULL,
            collateral TEXT NOT NULL,
            proceeds TEXT,
            alpha TEXT,
            entry_price TEXT,
            PRIMARY KEY (network, block, event_index)
        )
        """
    )
    open_cols = {row[1] for row in conn.execute("PRAGMA table_info(short_opens)")}
    if "proceeds" not in open_cols:
        conn.execute("ALTER TABLE short_opens ADD COLUMN proceeds TEXT")
    if "alpha" not in open_cols:
        conn.execute("ALTER TABLE short_opens ADD COLUMN alpha TEXT")
    if "entry_price" not in open_cols:
        conn.execute("ALTER TABLE short_opens ADD COLUMN entry_price TEXT")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS close_scan (
            network TEXT PRIMARY KEY,
            forward_next INTEGER NOT NULL,
            back_next INTEGER NOT NULL,
            floor INTEGER NOT NULL,
            done_back INTEGER NOT NULL,
            rescan_next INTEGER NOT NULL DEFAULT 0,
            price_next INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    scan_cols = {row[1] for row in conn.execute("PRAGMA table_info(close_scan)")}
    if "rescan_next" not in scan_cols:
        conn.execute("ALTER TABLE close_scan ADD COLUMN rescan_next INTEGER NOT NULL DEFAULT 0")
        conn.execute("UPDATE close_scan SET rescan_next = forward_next - 1 WHERE rescan_next = 0")
    if "price_next" not in scan_cols:
        conn.execute("ALTER TABLE close_scan ADD COLUMN price_next INTEGER NOT NULL DEFAULT 0")
        conn.execute("UPDATE close_scan SET price_next = forward_next - 1")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )


def get_setting(key: str, default: str = "") -> str:
    with _connect() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = ?", (key,)
        ).fetchone()
    return str(row["value"]) if row is not None else default


def set_setting(key: str, value: str) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (key, value),
        )


def wallet_names(default: str = "test1") -> list[str]:
    raw = get_setting("wallet_names", "")
    names: list[str] = []
    if raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                names = [str(item).strip() for item in parsed if str(item).strip()]
        except json.JSONDecodeError:
            names = []
    active = active_wallet_name(default)
    if active and active not in names:
        names.insert(0, active)
    if default not in names:
        names.append(default)
    # 去重保序
    seen: set[str] = set()
    ordered: list[str] = []
    for name in names:
        if name in seen:
            continue
        seen.add(name)
        ordered.append(name)
    return ordered


def save_wallet_names(names: list[str]) -> None:
    cleaned = []
    seen: set[str] = set()
    for name in names:
        item = str(name).strip()
        if not item or item in seen:
            continue
        seen.add(item)
        cleaned.append(item)
    set_setting("wallet_names", json.dumps(cleaned, ensure_ascii=False))


def active_wallet_name(default: str = "test1") -> str:
    return get_setting("active_wallet", default).strip() or default


def set_active_wallet_name(name: str) -> None:
    set_setting("active_wallet", str(name).strip())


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
        items[-1]["coldkey"] = items[-1]["detail"].get("coldkey", "")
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


def save_closes(rows: list[dict]) -> None:
    if not rows:
        return
    with _connect() as conn:
        conn.executemany(
            """
            INSERT INTO closes (
                network, block, event_index, closed_at, side, method,
                netuid, coldkey, alpha, refund, refund_unit, close_price
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(network, block, event_index) DO UPDATE SET
                close_price = CASE
                    WHEN excluded.close_price IS NOT NULL AND excluded.close_price != ''
                    THEN excluded.close_price
                    ELSE closes.close_price
                END
            """,
            [
                (
                    row["network"],
                    row["block"],
                    row["event_index"],
                    row["closed_at"],
                    row["side"],
                    row["method"],
                    row["netuid"],
                    row["coldkey"],
                    row["alpha"],
                    row["refund"],
                    row["refund_unit"],
                    row.get("close_price") or "",
                )
                for row in rows
            ],
        )


def list_closes(network: str, limit: int = 1000, *, owner: str | None = None) -> list[dict]:
    # 先按完整地址筛选，再取最近记录，避免全网的 LIMIT 挤掉自己的仓位。
    owner_clause = "" if owner is None else " AND coldkey = ?"
    params = (network, limit) if owner is None else (network, owner, limit)
    with _connect() as conn:
        rows = conn.execute(
            f"""
            SELECT block, event_index, closed_at, side, method, netuid, coldkey,
                   alpha, refund, refund_unit, pnl_tao, entry_price, close_price
            FROM closes WHERE network = ?{owner_clause}
            ORDER BY block DESC, event_index DESC
            LIMIT ?
            """,
            params,
        ).fetchall()
    return [dict(row) for row in rows]


def close_scan(network: str) -> dict | None:
    with _connect() as conn:
        row = conn.execute(
            "SELECT forward_next, back_next, floor, done_back, rescan_next, price_next FROM close_scan WHERE network = ?",
            (network,),
        ).fetchone()
    if row is None:
        return None
    return {
        "forward_next": row["forward_next"],
        "back_next": row["back_next"],
        "floor": row["floor"],
        "done_back": bool(row["done_back"]),
        "rescan_next": row["rescan_next"],
        "price_next": row["price_next"],
    }


def save_close_scan(
    network: str,
    forward_next: int,
    back_next: int,
    floor: int,
    done_back: bool,
    rescan_next: int,
    price_next: int,
) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO close_scan (
                network, forward_next, back_next, floor, done_back, rescan_next, price_next
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(network) DO UPDATE SET
                forward_next = excluded.forward_next,
                back_next = excluded.back_next,
                floor = excluded.floor,
                done_back = excluded.done_back,
                rescan_next = excluded.rescan_next,
                price_next = excluded.price_next
            """,
            (network, forward_next, back_next, floor, 1 if done_back else 0, rescan_next, price_next),
        )


def save_short_opens(rows: list[dict]) -> None:
    if not rows:
        return
    with _connect() as conn:
        conn.executemany(
            """
            INSERT INTO short_opens (
                network, block, event_index, coldkey, netuid, collateral, proceeds, alpha, entry_price
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(network, block, event_index) DO UPDATE SET
                proceeds = CASE
                    WHEN excluded.proceeds IS NOT NULL AND excluded.proceeds != ''
                    THEN excluded.proceeds ELSE short_opens.proceeds END,
                alpha = CASE
                    WHEN excluded.alpha IS NOT NULL AND excluded.alpha != ''
                    THEN excluded.alpha ELSE short_opens.alpha END,
                entry_price = CASE
                    WHEN excluded.entry_price IS NOT NULL AND excluded.entry_price != ''
                    THEN excluded.entry_price ELSE short_opens.entry_price END
            """,
            [
                (
                    row["network"],
                    row["block"],
                    row["event_index"],
                    row["coldkey"],
                    row["netuid"],
                    row["collateral"],
                    row.get("proceeds") or "",
                    row.get("alpha") or "",
                    row.get("entry_price") or "",
                )
                for row in rows
            ],
        )


def fill_short_pnl(network: str, scanned_from: int) -> None:
    """已完整读过开仓事件的区间里，空单盈亏 = 平仓退回 − 开仓抵押。"""
    with _connect() as conn:
        opens = conn.execute(
            """
            SELECT block, event_index, coldkey, netuid, collateral, entry_price
            FROM short_opens WHERE network = ? AND block >= ?
            ORDER BY block, event_index
            """,
            (network, scanned_from),
        ).fetchall()
        closes = conn.execute(
            """
            SELECT block, event_index, coldkey, netuid, refund
            FROM closes
            WHERE network = ? AND side = 'short' AND refund_unit = 'tao' AND block >= ?
            """,
            (network, scanned_from),
        ).fetchall()
        grouped: dict[tuple, list] = {}
        for opened in opens:
            grouped.setdefault((opened["coldkey"], opened["netuid"]), []).append(opened)
        updates = []
        for closed in closes:
            match = None
            for opened in grouped.get((closed["coldkey"], closed["netuid"]), []):
                if (opened["block"], opened["event_index"]) < (closed["block"], closed["event_index"]):
                    match = opened
                else:
                    break
            pnl = None
            entry = None
            if match is not None and closed["refund"] != "":
                pnl = format(Decimal(closed["refund"]) - Decimal(match["collateral"]), "f")
            if match is not None and match["entry_price"]:
                entry = match["entry_price"]
            updates.append((pnl, entry, network, closed["block"], closed["event_index"]))
        conn.executemany(
            """
            UPDATE closes SET pnl_tao = ?, entry_price = ?
            WHERE network = ? AND block = ? AND event_index = ?
            """,
            updates,
        )


def apply_known_short_pnl(network: str, pairs: list[tuple[int, int]]) -> None:
    """本机记下的开仓、平仓区块，直接算盈亏，不等整段回溯。"""
    if not pairs:
        return
    with _connect() as conn:
        for open_block, close_block in pairs:
            opened = conn.execute(
                """
                SELECT coldkey, netuid, collateral, entry_price FROM short_opens
                WHERE network = ? AND block = ?
                """,
                (network, open_block),
            ).fetchall()
            for row in opened:
                closed = conn.execute(
                    """
                    SELECT block, event_index, refund FROM closes
                    WHERE network = ? AND side = 'short' AND block = ? AND coldkey = ? AND netuid = ?
                    """,
                    (network, close_block, row["coldkey"], row["netuid"]),
                ).fetchone()
                if closed is None or closed["refund"] == "":
                    continue
                pnl = format(Decimal(closed["refund"]) - Decimal(row["collateral"]), "f")
                conn.execute(
                    """
                    UPDATE closes SET pnl_tao = ?, entry_price = COALESCE(?, entry_price)
                    WHERE network = ? AND block = ? AND event_index = ?
                    """,
                    (pnl, row["entry_price"] or None, network, closed["block"], closed["event_index"]),
                )


def _block_of(extrinsic_id: str | None) -> int | None:
    head = str(extrinsic_id or "").split("-", 1)[0]
    if head.isdigit():
        return int(head)
    return None


def short_action_pairs(network: str) -> list[tuple[int, int]]:
    """本机提交的做空开仓、平仓配成一对，返回 (开仓区块, 平仓区块)。"""
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT action, netuid, extrinsic_id
            FROM actions
            WHERE network = ? AND side = 'short' AND success = 1 AND action IN ('open', 'close')
            ORDER BY id
            """,
            (network,),
        ).fetchall()
    pending: dict[int, int] = {}
    pairs: list[tuple[int, int]] = []
    for row in rows:
        block = _block_of(row["extrinsic_id"])
        if block is None:
            continue
        netuid = int(row["netuid"])
        if row["action"] == "open":
            pending[netuid] = block
        elif netuid in pending:
            pairs.append((pending.pop(netuid), block))
    return pairs


def action_blocks(network: str) -> list[int]:
    """本机提交过的平仓所在区块。用来先记下这几笔，不等整段回溯。"""
    blocks: list[int] = []
    for item in history(network, 400):
        if item["action"] != "close" or not item["extrinsic_id"]:
            continue
        head = str(item["extrinsic_id"]).split("-", 1)[0]
        if head.isdigit():
            blocks.append(int(head))
    return blocks


def samples(network: str) -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT ts, pnl_tao FROM samples WHERE network = ? ORDER BY id",
            (network,),
        ).fetchall()
    return [{"ts": row["ts"], "pnl_tao": row["pnl_tao"]} for row in rows]
