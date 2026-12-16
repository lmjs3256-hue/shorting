"""借贷控制台。测试网可以下单；主网只读，用来看已开仓位、剩余额度和自己的空单。"""

from __future__ import annotations

import asyncio
from decimal import Decimal
from typing import Any

from bittensor import Client, Wallet
from bittensor.balance import Balance
from bittensor.intents.lending import (
    CloseBuyLong,
    CloseLong,
    CloseShort,
    OpenBuyLong,
    OpenLong,
    OpenShort,
)
from bittensor.result import BittensorError, ChainError

import journal

WALLET_NAME = "test1"
SIDES = ("short", "borrow", "long")

SIDE_LABEL = {"short": "做空", "borrow": "借贷", "long": "做多"}

PREVIEW_LABEL = {
    "proceeds_tao": "卖出大约得到 TAO",
    "min_tao_out": "最少接受 TAO",
    "cover_tao": "覆盖要求 TAO",
    "min_collateral_tao": "当前最少抵押 TAO",
    "collateral_tao": "将锁定抵押 TAO",
    "interest_tao": "利息 TAO",
    "buyback_cost_tao": "买回成本 TAO",
    "max_tao_in": "买回上限 TAO",
    "refund_tao": "平仓退回 TAO",
    "borrowed_tao": "借入 TAO",
    "collateral_alpha": "锁定 alpha",
    "interest_alpha_sold": "付利息卖掉的 alpha",
    "repay_tao": "平仓要还的 TAO",
    "repay_alpha_sold": "还债卖掉的 alpha",
    "collateral_returned_alpha": "退回质押的 alpha",
    "bought_alpha": "借来的 TAO 买到的 alpha",
}

ERROR_HINT = {
    "ShortingDisabled": "链上已关闭新开空仓。",
    "LongingDisabled": "链上已关闭借贷，已有仓仍可平。",
    "BuyLongingDisabled": "链上已关闭做多，已有仓仍可平。",
    "BelowMinNotional": "仓位小于链上最小金额。",
    "NoPosition": "这个子网上没有对应持仓。",
    "CloseInsolvent": "锁定的资产不够平仓，价格要回到能覆盖的位置才能关。",
    "ShortInterestCapExceeded": "这个子网的做空额度已经用满。",
    "LongInterestCapExceeded": "这个子网的借贷额度已经用满。",
    "InsufficientBalance": "可用 TAO 不够付这笔抵押或还款。",
    "CoverageNotMet": "抵押不够覆盖，价格在报价之后又动了。",
    "SlippageExceeded": "成交价超出 5% 的允许范围，这笔没有成交。",
}


def plain(value: Any) -> Any:
    if hasattr(value, "decimal"):
        return format(value.decimal, "f")
    if isinstance(value, dict):
        return {str(key): plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(item) for item in value]
    if isinstance(value, (int, str, bool)) or value is None:
        return value
    if isinstance(value, float):
        return format(Decimal(str(value)), "f")
    return str(value)


def _num(value: Any) -> Decimal:
    if value is None or value == "":
        return Decimal(0)
    return Decimal(str(value))


def explain(exc: Exception) -> str:
    name = getattr(exc, "name", None)
    hint = ERROR_HINT.get(name or "", "")
    text = str(exc).strip() or exc.__class__.__name__
    return f"{hint} {text}".strip()


def _intent(side: str, action: str, netuid: int, amount: str | None, hotkey: str, tolerance: float):
    if side not in SIDES:
        raise BittensorError("方向只能是做空、借贷或做多。")
    if action == "close":
        if side == "short":
            return CloseShort(netuid=netuid, rate_tolerance=tolerance)
        if side == "borrow":
            return CloseLong(netuid=netuid)
        return CloseBuyLong(netuid=netuid)
    if amount is None:
        raise BittensorError("开仓需要填写数量。")
    if side == "short":
        return OpenShort(netuid=netuid, alpha=amount, rate_tolerance=tolerance)
    if side == "borrow":
        return OpenLong(netuid=netuid, hotkey_ss58=hotkey, tao=amount, rate_tolerance=tolerance)
    return OpenBuyLong(netuid=netuid, hotkey_ss58=hotkey, tao=amount, rate_tolerance=tolerance)


class LendingChain:
    def __init__(self) -> None:
        self.wallet = Wallet(WALLET_NAME)
        self.network = "test"
        self.clients: dict[str, Client] = {}
        self.writers: dict[str, Client] = {}
        self.write_lock = asyncio.Lock()
        self._names: dict[str, dict] = {}
        self._markets: dict[str, dict] = {}
        self._markets_at: dict[str, float] = {}

    async def _ensure(self, network: str) -> None:
        if network in self.clients:
            self.writers[network] = self.clients[network]
            return
        endpoints = (
            ["finney", "wss://lite.chain.opentensor.ai:443", "wss://lite.sub.latent.to:443"]
            if network == "finney"
            else ["test"]
        )
        last: Exception | None = None
        for index, endpoint in enumerate(endpoints):
            if index:
                await asyncio.sleep(11)
            client = Client(endpoint)
            try:
                await client.connect()
            except Exception as exc:
                last = exc
                try:
                    await client.close()
                except Exception:
                    pass
                continue
            self.clients[network] = client
            self.writers[network] = client
            return
        detail = str(last) if last else "没有可用节点"
        if network == "finney":
            raise BittensorError(
                "主网 RPC 连不上。官方入口 wss://entrypoint-finney.opentensor.ai "
                "限制同一来源 10 秒内新建太多 WebSocket，会直接回 HTTP 429。"
                f"备用节点也没连上。{detail}"
            )
        raise BittensorError(f"测试网 RPC 连不上。{detail}")

    async def start(self) -> None:
        await self._ensure("test")

    async def stop(self) -> None:
        for client in (*self.clients.values(), *self.writers.values()):
            await client.close()

    @property
    def read(self) -> Client:
        return self.clients[self.network]

    @property
    def write(self) -> Client:
        return self.writers[self.network]

    async def use(self, network: str) -> None:
        if network not in ("test", "finney"):
            raise BittensorError("网络只能是测试网或主网。")
        await self._ensure(network)
        self.network = network

    @property
    def address(self) -> str:
        return self.wallet.coldkeypub.ss58_address

    @property
    def hotkey(self) -> str:
        return self.wallet.hotkeypub.ss58_address

    async def status(self) -> dict:
        client = self.read
        assert client is not None
        balance, block, params = await asyncio.gather(
            client.balances.get(self.address),
            client._substrate.block_number(),
            client.lending.lending_params(),
        )
        params = plain(params)
        return {
            "network": self.network,
            "read_only": False,
            "wallet": WALLET_NAME,
            "address": self.address,
            "hotkey": self.hotkey,
            "free_tao": plain(balance),
            "block": block,
            "shorting_enabled": params["shorting_enabled"],
            "borrowing_enabled": params["longing_enabled"],
            "longing_enabled": params["buy_longing_enabled"],
            "min_notional_tao": params["lending"]["min_notional_tao"],
            "block_seconds": 12,
        }

    async def market(self, netuid: int) -> dict:
        client = self.read
        assert client is not None
        market, stake = await asyncio.gather(
            client.lending.lending_market(netuid),
            client.staking.stake(self.address, self.hotkey, netuid),
        )
        if market is None:
            raise BittensorError(f"子网 {netuid} 不存在。")
        body = plain(market)
        body["staked_alpha"] = plain(stake)
        names = self._names.get(self.network, {})
        body["name"] = names.get(netuid) or names.get(str(netuid)) or ""
        return body

    async def markets(self) -> dict:
        now = asyncio.get_event_loop().time()
        cached = self._markets.get(self.network)
        if cached is not None and now - self._markets_at.get(self.network, 0) < 45:
            return cached
        client = self.read
        names = plain(await client.subnets.subnet_names())
        current = self._names.setdefault(self.network, {})
        for key, value in names.items():
            current.setdefault(int(key), value)
        netuids = sorted(self._names[self.network])
        semaphore = asyncio.Semaphore(8)

        async def one(netuid: int):
            async with semaphore:
                try:
                    market = await client.lending.lending_market(netuid)
                except Exception:
                    return None
            if not market:
                return None
            row = plain(market)
            if _num(row.get("pool_tao")) <= 0:
                return None
            row["name"] = self._names[self.network].get(netuid, "")
            return row

        rows = [row for row in await asyncio.gather(*(one(netuid) for netuid in netuids)) if row]
        rows.sort(key=lambda row: _num(row.get("short_room_tao")), reverse=True)
        payload = {"network": self.network, "rows": rows}
        self._markets[self.network] = payload
        self._markets_at[self.network] = now
        return payload

    async def positions(self) -> dict:
        network = self.network
        client = self.clients[network]
        address = self.address
        block = await client._substrate.block_number()
        shorts, borrows, longs = await asyncio.gather(
            client.lending.short_positions(address),
            client.lending.long_positions(address),
            client.lending.buy_long_positions(address),
        )
        short_rows = [await self._short_row(plain(row), block, client, network) for row in shorts or []]
        borrow_rows = [await self._long_row("borrow", plain(row), block, client, network) for row in borrows or []]
        long_rows = [await self._long_row("long", plain(row), block, client, network) for row in longs or []]
        if self.network == network:
            self._note_missing("short", short_rows)
            self._note_missing("borrow", borrow_rows)
            self._note_missing("long", long_rows)
        pnl = sum((_num(row["pnl_tao"]) for row in short_rows), Decimal(0))
        journal.sample(network, format(pnl, "f"))
        return {
            "network": network,
            "block": block,
            "shorts": short_rows,
            "borrows": borrow_rows,
            "longs": long_rows,
            "unrealized_pnl_tao": format(pnl, "f"),
            "samples": journal.samples(network),
        }

    async def _short_row(self, row: dict, block: int, client: Client, network: str) -> dict:
        netuid = int(row["netuid"])
        quote: dict | None = None
        quote_error = ""
        try:
            quote = plain(await client.lending.quote_close_short(netuid, self.address))
        except Exception as exc:
            quote_error = explain(exc)
        refund = _num((quote or {}).get("refund_tao"))
        collateral = _num(row.get("collateral_tao"))
        pnl = refund - collateral if quote else None
        saved = journal.entry(network, "short", netuid)
        entry_pnl = None
        if quote and saved and saved.get("collateral_tao"):
            entry_pnl = refund - _num(saved["collateral_tao"])
        row.update(
            {
                "side": "short",
                "quote": quote,
                "quote_error": quote_error,
                "pnl_tao": None if pnl is None else format(pnl, "f"),
                "pnl_vs_entry_tao": None if entry_pnl is None else format(entry_pnl, "f"),
                "entry": saved,
                "blocks_left": max(int(row["ends_from"]) - block, 0),
                "seconds_left": max(int(row["ends_from"]) - block, 0) * 12,
            }
        )
        return row

    async def _long_row(self, side: str, row: dict, block: int, client: Client, network: str) -> dict:
        netuid = int(row["netuid"])
        quote = None
        quote_error = ""
        try:
            if side == "borrow":
                quote = plain(await client.lending.quote_close_long(netuid, self.address))
            else:
                quote = plain(await client.lending.quote_close_buy_long(netuid, self.address))
        except Exception as exc:
            quote_error = explain(exc)
        saved = journal.entry(network, side, netuid)
        alpha_pnl = None
        if quote and saved and saved.get("collateral_alpha"):
            alpha_pnl = _num(quote.get("collateral_returned_alpha")) - _num(saved["collateral_alpha"])
        row.update(
            {
                "side": side,
                "quote": quote,
                "quote_error": quote_error,
                "pnl_alpha": None if alpha_pnl is None else format(alpha_pnl, "f"),
                "entry": saved,
                "blocks_left": max(int(row["ends_from"]) - block, 0),
                "seconds_left": max(int(row["ends_from"]) - block, 0) * 12,
            }
        )
        return row

    def _note_missing(self, side: str, rows: list[dict]) -> None:
        live = {int(row["netuid"]) for row in rows}
        # 只标记本控制台开过、现在链上没有的仓。逐条查会扫全表，这里用历史开仓记录。
        for item in journal.history(self.network, 200):
            if item["action"] != "open" or item["side"] != side or not item["success"]:
                continue
            netuid = int(item["netuid"])
            if netuid in live or journal.entry(self.network, side, netuid) is None:
                continue
            journal.record_action(
                self.network,
                "ended",
                side,
                netuid,
                success=True,
                extrinsic_id=None,
                detail={"note": "链上已经没有这个仓，可能已平掉或被链自动结束。"},
            )
            journal.forget(self.network, side, netuid)

    async def _rooms(self, client: Client, netuids: set[int]) -> dict[int, dict]:
        semaphore = asyncio.Semaphore(4)

        async def one(netuid: int):
            async with semaphore:
                try:
                    market = await client.lending.lending_market(netuid)
                except Exception:
                    return netuid, {"short": "0", "long": "0"}
            if not market:
                return netuid, {"short": "0", "long": "0"}
            return netuid, {
                "short": plain(market["short_room_tao"]),
                "long": plain(market["long_room_tao"]),
                "spot": plain(market["spot_price"]),
            }

        pairs = await asyncio.gather(*(one(netuid) for netuid in netuids))
        return {netuid: room for netuid, room in pairs}

    async def _fill_names(self, client: Client, netuids: set[int], network: str) -> None:
        from bittensor.reads.base import utf8_text

        needed = sorted(netuids)
        if not needed:
            return
        idents = await client._substrate.query_batch(
            "SubtensorModule",
            "SubnetIdentitiesV3",
            [[netuid] for netuid in needed],
        )
        store = self._names.setdefault(network, {})
        for netuid, ident in zip(needed, idents):
            raw = ident.get("subnet_name") if isinstance(ident, dict) else ""
            store[netuid] = str(utf8_text(raw) or "").strip()

    def _book_row(self, side: str, key, value: dict, block: int) -> dict:
        netuid, coldkey = int(key[0]), str(key[1])
        opened = int(value.get("opened_at") or 0)
        ago = max(block - opened, 0)
        names = self._names.get(self.network, {})
        if side == "short":
            size = int(value["q"])
            amount = int(value["proceeds"])
            collateral = int(value["collateral"])
        else:
            size = int(value.get("collateral") or 0)
            amount = int(value.get("lifted_tao") or 0)
            collateral = size
        return {
            "side": side,
            "netuid": netuid,
            "name": names.get(netuid, ""),
            "coldkey": coldkey,
            "mine": coldkey == self.address,
            "alpha": format(Balance.from_rao(size, netuid).decimal, "f"),
            "proceeds_tao": format(Balance.from_rao(amount).decimal, "f"),
            "collateral_tao": format(Balance.from_rao(collateral, 0 if side == "short" else netuid).decimal, "f"),
            "opened_at": opened,
            "blocks_ago": ago,
            "seconds_ago": ago * 12,
        }

    async def open_shorts(self) -> dict:
        network = self.network
        client = self.clients[network]
        block, shorts, borrows, longs = await asyncio.gather(
            client._substrate.block_number(),
            client._substrate.query_map("Lending", "Positions"),
            client._substrate.query_map("Lending", "LongPositions"),
            client._substrate.query_map("Lending", "BuyLongPositions"),
        )
        rows = [
            *(self._book_row("short", key, value, block) for key, value in shorts or []),
            *(self._book_row("borrow", key, value, block) for key, value in borrows or []),
            *(self._book_row("long", key, value, block) for key, value in longs or []),
        ]
        await self._fill_names(client, {row["netuid"] for row in rows}, network)
        rooms = await self._rooms(client, {row["netuid"] for row in rows})
        for row in rows:
            row["name"] = self._names.get(network, {}).get(row["netuid"], "")
            room = rooms.get(row["netuid"], {})
            row["room_tao"] = room.get("long") if row["side"] != "short" else room.get("short")
            spot = _num(room.get("spot"))
            opened = _num(row["proceeds_tao"])
            current = _num(row["alpha"]) * spot
            if spot > 0:
                pnl = opened - current if row["side"] == "short" else current - opened
                row["pnl_tao"] = format(pnl, "f")
            else:
                row["pnl_tao"] = ""
            row["network"] = network
        return {
            "network": network,
            "block": block,
            "count": len(rows),
            "shorts": sum(row["side"] == "short" for row in rows),
            "borrows": sum(row["side"] == "borrow" for row in rows),
            "longs": sum(row["side"] == "long" for row in rows),
            "rows": rows,
        }

    async def preview(self, side: str, action: str, netuid: int, amount: str | None, tolerance: float) -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在上链，等它完成再报价。")
        async with self.write_lock:
            intent = _intent(side, action, netuid, amount, self.hotkey, tolerance)
            plan = await self.write.plan(intent, self.wallet, shielded=True)
        body = plan.to_dict()
        body["labels"] = {key: PREVIEW_LABEL.get(key, key) for key in (body.get("preview") or {})}
        body["side"] = side
        body["action"] = action
        body["side_label"] = SIDE_LABEL[side]
        body["reasons"] = explain_plan(body)
        return body

    async def submit(self, side: str, action: str, netuid: int, amount: str | None, tolerance: float) -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在上链。")
        async with self.write_lock:
            intent = _intent(side, action, netuid, amount, self.hotkey, tolerance)
            plan = await self.write.plan(intent, self.wallet, shielded=True)
            preview = plan.to_dict()
            if not plan.ok:
                raise BittensorError(" ".join(explain_plan(preview)) or "报价没有通过，没有上链。")
            result = await self.write.execute(
                intent,
                self.wallet,
                shielded=True,
                wait_for_inclusion=True,
                wait_for_finalization=False,
            )
            payload = result.to_dict()
            detail = {"preview": preview.get("preview"), "fee_tao": payload.get("fee_tao"), "message": payload.get("message")}
            journal.record_action(
                self.network,
                action,
                side,
                netuid,
                success=bool(result.success),
                extrinsic_id=result.extrinsic_id,
                detail=detail,
            )
            if result.success and action == "open":
                journal.remember_open(self.network, side, netuid, preview.get("preview") or {})
            if result.success and action == "close":
                journal.forget(self.network, side, netuid)
            if not result.success:
                raise BittensorError(payload.get("message") or "上链失败。")
            self._markets.pop(self.network, None)
            self._markets_at.pop(self.network, None)
            return {"result": payload, "preview": preview.get("preview"), "summary": preview.get("summary")}


def _tao_numbers(text: str) -> list[str]:
    import re

    return [item.replace(",", "") for item in re.findall(r"τ([0-9,]+\.?[0-9]*)", text)]


def explain_plan(body: dict) -> list[str]:
    """把报价里的英文拦下原因写成页面上能直接看懂的话。"""
    preview = body.get("preview") or {}
    collateral = preview.get("collateral_tao") or ""
    proceeds = preview.get("proceeds_tao") or ""
    least = preview.get("min_collateral_tao") or ""
    reasons: list[str] = []
    for item in body.get("violations") or []:
        text = str(item)
        if "cannot pay the" in text and "collateral" in text:
            amounts = _tao_numbers(text)
            free = amounts[0] if amounts else ""
            need = amounts[1] if len(amounts) > 1 else collateral
            reasons.append(
                f"金额不够。可用 {free} TAO，这笔要另从余额锁抵押 {need} TAO。"
                f"卖出大约得到 {proceeds} TAO，那部分是池子付的，不能拿来抵抵押。"
            )
        elif "below the" in text and "cover" in text:
            reasons.append(f"抵押不够覆盖。按现在的池子，至少要锁 {least} TAO。")
        elif "more TAO" in text:
            amounts = _tao_numbers(text)
            short = amounts[0] if amounts else ""
            reasons.append(f"金额不够。平仓还款还差 {short} TAO。" if short else "金额不够。可用余额不够还这笔借入的 TAO。")
        else:
            reasons.append(text)
    return reasons


def is_chain_error(exc: Exception) -> bool:
    return isinstance(exc, (BittensorError, ChainError, ValueError))
