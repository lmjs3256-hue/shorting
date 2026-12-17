"""离线回归：不连接节点、不读真实钱包、不写账本。"""

import asyncio
import unittest
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from chain import BittensorError, ChainError, LendingChain


class QuickShortTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.market = {"spot_price": "0.02", "short_room_tao": "25"}
        self.params = {"shorting_enabled": True, "lending": {"min_notional_tao": "0.25"}}
        self.preview = {"proceeds_tao": "9.98", "collateral_tao": "32.5"}
        self.client = SimpleNamespace(
            lending=SimpleNamespace(
                lending_market=AsyncMock(return_value=self.market),
                lending_params=AsyncMock(return_value=self.params),
                short_position=AsyncMock(return_value=None),
            ),
            plan=AsyncMock(return_value=Mock(ok=True, to_dict=lambda: {"preview": self.preview})),
            execute=AsyncMock(return_value=Mock(success=True, extrinsic_id="mock", to_dict=lambda: {})),
        )
        self.chain = LendingChain.__new__(LendingChain)
        self.chain.network = "test"
        self.chain.writers = {"test": self.client}
        self.chain.wallet = SimpleNamespace(coldkeypub=SimpleNamespace(ss58_address="mock"))
        self.chain.wallet_name = "demo"
        self.chain.write_lock = asyncio.Lock()
        self.chain._ensure_signing = Mock()
        self.chain._markets = {}
        self.chain._markets_at = {}
        ledger = patch("chain.journal")
        self.journal = ledger.start()
        self.addCleanup(ledger.stop)

    async def quote(self, shrink=False, shielded=True):
        return await self.chain.quick_short_preview(28, Decimal("10"), shrink, shielded)

    async def test_one_confirmed_encrypted_order(self):
        quote = await self.quote()
        self.assertEqual(Decimal(quote["amount"]), 500)
        self.assertFalse(quote["shrunk"])
        self.assertTrue(quote["shielded"])
        self.client.execute.assert_not_awaited()
        self.chain._ensure_signing.assert_not_called()
        await self.chain.submit_quick_short(quote["token"], "page-auth")
        self.chain._ensure_signing.assert_called_once_with("page-auth")
        with self.assertRaises(BittensorError):
            await self.chain.submit_quick_short(quote["token"])
        self.client.execute.assert_awaited_once()
        call = self.client.execute.await_args
        self.assertTrue(call.kwargs["shielded"])
        self.assertEqual(call.args[0].netuid, 28)
        self.assertEqual(call.args[0].alpha.rao, 500_000_000_000)
        self.assertEqual(call.args[0].collateral.rao, 32_500_000_000)
        self.journal.remember_open.assert_called_once_with("test", "short", 28, {**self.preview, "coldkey": "mock"})

    async def test_plaintext_open_short_keeps_choice(self):
        quote = await self.quote(shielded=False)
        self.assertFalse(quote["shielded"])
        self.client.plan.assert_awaited()
        self.assertFalse(self.client.plan.await_args.kwargs["shielded"])
        await self.chain.submit_quick_short(quote["token"], "page-auth")
        self.assertFalse(self.client.execute.await_args.kwargs["shielded"])

    async def test_optional_shrink_and_minimum(self):
        self.market["short_room_tao"] = "3"
        self.assertEqual((await self.quote())["status"], "insufficient_room")
        self.preview["proceeds_tao"] = "2.99"
        quote = await self.quote(True)
        self.assertTrue(quote["shrunk"])
        self.assertEqual(quote["exposure_tao"], "3")
        self.assertEqual(Decimal(quote["amount"]), 150)
        for room in ("0", "0.249"):
            self.market["short_room_tao"] = room
            blocked = await self.quote(True)
            self.assertEqual(blocked["status"], "insufficient_room")
            self.assertNotIn("token", blocked)
        self.client.execute.assert_not_awaited()

    async def test_only_quota_errors_can_retry(self):
        self.client.plan.side_effect = ChainError("cap", name="ShortInterestCapExceeded")
        self.assertEqual((await self.quote())["status"], "insufficient_room")
        self.client.plan.side_effect = ChainError("balance", name="InsufficientBalance")
        with self.assertRaises(ChainError):
            await self.quote(True)
        self.client.lending.short_position.return_value = {"netuid": 28}
        with self.assertRaisesRegex(BittensorError, "已有空仓"):
            await self.quote()
        self.client.execute.assert_not_awaited()

    async def test_expired_replaced_or_wrong_context(self):
        old = await self.quote()
        new = await self.quote()
        with self.assertRaises(BittensorError):
            await self.chain.submit_quick_short(old["token"])
        with patch("chain.time.monotonic", return_value=float("inf")):
            with self.assertRaises(BittensorError):
                await self.chain.submit_quick_short(new["token"])
        for field, replacement in (("network", "finney"), ("wallet", object())):
            quote = await self.quote()
            with patch.object(self.chain, field, replacement):
                with self.assertRaises(BittensorError):
                    await self.chain.submit_quick_short(quote["token"])
        self.client.execute.assert_not_awaited()

    async def test_unknown_result_never_resubmits(self):
        quote = await self.quote()
        self.client.execute.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            await self.chain.submit_quick_short(quote["token"])
        with self.assertRaises(BittensorError):
            await self.chain.submit_quick_short(quote["token"])
        self.client.execute.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
