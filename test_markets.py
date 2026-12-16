"""离线验证子网列表的手动刷新和网络隔离。"""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from chain import LendingChain
from rpc_reads import BackgroundReads


def client(name):
    return SimpleNamespace(
        subnets=SimpleNamespace(subnet_names=AsyncMock(return_value={28: name})),
        lending=SimpleNamespace(
            lending_market=AsyncMock(return_value={
                "netuid": 28, "short_room_tao": "12", "pool_tao": "100",
            }),
            lending_params=AsyncMock(return_value={
                "shorting_enabled": True, "buy_longing_enabled": True, "longing_enabled": False,
                "lending": {"min_notional_tao": "1"},
            }),
        ),
    )


class MarketTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        c = self.chain = LendingChain.__new__(LendingChain)
        c.network = "test"
        c.clients = {"test": client("A"), "finney": client("B")}
        c._readers = {network: BackgroundReads(node, asyncio.Lock()) for network, node in c.clients.items()}
        c._names, c._markets, c._markets_at, c._market_locks = {}, {}, {}, {}

    async def test_manual_refresh_bypasses_cache(self):
        c = self.chain
        first = await c.markets()
        self.assertEqual(first["rules"], {"long": True, "short": True, "borrow": False, "minimum": "1"})
        self.assertIs(await c.markets(), first)
        c.clients["test"].subnets.subnet_names.return_value = {28: "changed"}
        current = await c.markets(refresh=True)
        self.assertEqual(current["rows"][0]["name"], "changed")
        self.assertEqual(c.clients["test"].lending.lending_market.await_count, 2)
        self.assertIs(await c.markets(), current)

    async def test_overlapping_refreshes_and_network_switch(self):
        c = self.chain
        started, release = asyncio.Event(), asyncio.Event()

        async def names():
            started.set()
            await release.wait()
            return {28: "A"}

        c.clients["test"].subnets.subnet_names.side_effect = names
        first = asyncio.create_task(c.markets())
        await started.wait()
        manual = asyncio.create_task(c.markets(refresh=True))
        await asyncio.sleep(0)
        c.network = "finney"
        other = await c.markets()
        release.set()
        self.assertIs(await first, await manual)
        self.assertEqual(first.result()["network"], "test")
        self.assertEqual(first.result()["rows"][0]["name"], "A")
        self.assertIs(await c.markets(), other)
        self.assertEqual(other["rows"][0]["name"], "B")
        c.clients["test"].lending.lending_market.assert_awaited_once()

    async def test_owner_index_keeps_side_and_subnet_without_market_reads(self):
        node = self.chain.clients["test"]
        node._substrate = SimpleNamespace(block_number=AsyncMock(return_value=10),
                                          query_map=AsyncMock(side_effect=[
                                              [((28, "shorter"), {})], [], [((28, "buyer"), {})],
                                          ]))
        data = await self.chain.open_shorts(index_only=True)
        self.assertEqual(data["rows"], [
            {"side": "short", "netuid": 28, "coldkey": "shorter"},
            {"side": "long", "netuid": 28, "coldkey": "buyer"},
        ])
        node.lending.lending_market.assert_not_awaited()
