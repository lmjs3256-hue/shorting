"""离线测试做多抵押及额度上限，不连接节点或签名。"""

import asyncio
import unittest
from decimal import Decimal
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

from chain import Balance, BittensorError, LendingChain, _long_capacity, _stake_options, explain_plan


def alpha(n):
    return Balance.from_rao(int(Decimal(str(n)) * 10**9), 28)


class LongTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.staking = NS(
            stake_for_coldkey=AsyncMock(return_value=[
                NS(coldkey="alice", hotkey=k, netuid=n, stake=alpha(v))
                for k, n, v in [("A", 28, 4), ("B", 28, 8), ("C", 29, 50)]
            ]),
            stake_availability=AsyncMock(return_value={"total": alpha(12), "available": alpha(7)}),
        )
        self.client = NS(staking=self.staking, plan=AsyncMock(), execute=AsyncMock())
        self.client.plan.return_value = Mock(ok=True, to_dict=lambda: {"preview": {"collateral_alpha": "7"}})
        c = self.chain = LendingChain.__new__(LendingChain)
        c.write_lock = asyncio.Lock()
        c.network = "test"
        c.wallet = NS(coldkeypub=NS(ss58_address="alice"), hotkeypub=NS(ss58_address="default"))
        c.wallet_name = "test-wallet"
        c.writers = {"test": self.client}
        c._execute = AsyncMock()

    async def test_single_hotkey_and_subnet_limits(self):
        data = await _stake_options(self.client, "alice", 28)
        self.assertEqual(data["staked_alpha"], "12")
        self.assertEqual([(r["hotkey"], r["available"]) for r in data["stakes"]], [("B", "7"), ("A", "4")])
        self.assertEqual((await _stake_options(self.client, "alice", 30))["stakes"], [])

    async def test_capacity_checks_minimum_room_and_buffer(self):
        async def quote(netuid, amount, collateral):
            self.assertEqual(netuid, 28)
            self.assertGreaterEqual(amount, 1)
            return {"covered": collateral >= amount}

        view = NS(lending=NS(
            lending_market=AsyncMock(return_value={"is_dissolving": False, "long_room_tao": Balance.from_tao(20)}),
            lending_params=AsyncMock(return_value={"buy_longing_enabled": True,
                                                   "lending": {"min_notional_tao": Balance.from_tao(1)}}),
            quote_open_buy_long=quote,
        ))
        self.assertEqual(await _long_capacity(view, 28, 0), "0")
        self.assertEqual(await _long_capacity(view, 28, alpha(7).rao), "6.66")
        self.assertEqual(await _long_capacity(view, 28, alpha(100).rao), "20")

    async def test_preview_and_submit_use_chosen_key(self):
        args = ("long", "open", 28, "1", 0.05)
        plan = await self.chain.preview(*args, hotkey="B")
        self.assertEqual(plan["hotkey"], "B")
        self.assertEqual(self.client.plan.await_args.args[0].hotkey_ss58, "B")
        for cap in (None, "6.999999999"):
            with self.assertRaises(BittensorError):
                await self.chain.submit(*args, hotkey="B", max_collateral_alpha=cap)
        self.chain._execute.assert_not_awaited()
        await self.chain.submit(*args, hotkey="B", max_collateral_alpha="7")
        self.assertEqual(self.chain._execute.await_args.args[3].hotkey_ss58, "B")
        self.staking.stake_availability.return_value["available"] = alpha(6)
        with self.assertRaisesRegex(BittensorError, "抵押不足"):
            await self.chain.submit(*args, hotkey="B", max_collateral_alpha="7")
        self.chain._execute.assert_awaited_once()

    def test_shortfall_is_translated_and_deduplicated(self):
        err = "the stake on demoHotkey1234 on netuid 28 is 0.000000000ד; it cannot lock 6,297.426736347ד"
        reasons = explain_plan({"violations": [err, err]})
        self.assertEqual(len(reasons), 1)
        self.assertIn("还差 6,297.426736347 α", reasons[0])
        self.assertIn("demo…1234", reasons[0])
        self.assertNotIn("demoHotkey1234", reasons[0])
