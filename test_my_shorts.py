"""离线验证我的空单；不连接节点，不访问实际钱包和账本。"""

import asyncio
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import journal
from chain import BittensorError, CloseShort, LendingChain, _intent
from rpc_reads import BackgroundReads


class MyShortsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = patch.object(journal, "DB_PATH", Path(tmp.name) / "ledger.sqlite")
        db.start()
        self.addCleanup(db.stop)
        self.row = {
            "coldkey": "alice", "netuid": 28, "opened_at": 100, "amount_alpha": "20",
            "proceeds_tao": "5", "collateral_tao": "15", "debt_value_tao": "4", "ends_from": 200,
        }
        self.client = SimpleNamespace(
            _substrate=SimpleNamespace(block_number=AsyncMock(return_value=120)),
            lending=SimpleNamespace(
                short_positions=AsyncMock(return_value=[self.row]),
                buy_long_positions=AsyncMock(return_value=[{
                    "coldkey": "alice", "netuid": 28, "opened_at": 102, "ends_from": 202,
                    "amount_tao": "10", "collateral_alpha": "52",
                }]),
                long_positions=AsyncMock(return_value=[]),
                quote_close_buy_long=AsyncMock(return_value={"collateral_returned_alpha": "30"}),
                short_position=AsyncMock(return_value=self.row),
                quote_close_short=AsyncMock(return_value={"refund_tao": "15.9"}),
            ),
            plan=AsyncMock(return_value=Mock(ok=True, to_dict=lambda: {"preview": {"refund_tao": "15.9"}})),
            execute=AsyncMock(return_value=Mock(success=True, extrinsic_id="mock", to_dict=lambda: {})),
        )
        c = self.chain = LendingChain.__new__(LendingChain)
        c.network = "test"
        c.clients = c.writers = {"test": self.client}
        c.wallet = SimpleNamespace(coldkeypub=SimpleNamespace(ss58_address="alice"))
        c.wallet_name = "demo"
        c.write_lock = asyncio.Lock()
        c._readers = {"test": BackgroundReads(self.client, c.write_lock)}
        c._ensure_signing = Mock(return_value=c.wallet)
        c._close_quote = None
        c._markets, c._markets_at = {}, {}

    async def preview(self):
        return await self.chain.preview_short_close("test", "alice", 28, 100, "20")

    async def test_wallet_and_network_filter_before_limit(self):
        with journal._connect() as db:
            for i, (network, side, owner) in enumerate([
                ("test", "short", "alice"), ("test", "short", "other-alice"),
                ("finney", "short", "alice"), ("test", "long", "alice"),
            ]):
                db.execute(
                    "INSERT INTO closes(network,block,event_index,closed_at,side,method,netuid,"
                    "coldkey,alpha,refund,refund_unit) VALUES (?, ?, 0, '', ?, 'voluntary', 28, ?, '20', '15', 'tao')",
                    (network, i, side, owner),
                )
        data = await self.chain.positions(personal=True)
        self.client.lending.short_positions.assert_awaited_once_with("alice")
        self.client.lending.quote_close_short.assert_awaited_once_with(28, "alice")
        self.assertEqual([r["block"] for r in data["closed"]], [3, 0])
        self.assertEqual(journal.list_closes("test", 1, owner="alice"), data["closed"][:1])
        self.assertEqual(data["longs"][0]["side"], "long")
        self.assertEqual(data["longs"][0]["quote"]["collateral_returned_alpha"], "30")
        self.assertEqual(len(journal.list_closes("test")), 3)
        self.assertEqual(Decimal(data["shorts"][0]["pnl_tao"]), Decimal("0.9"))

    async def test_confirm_only_once_encrypted(self):
        q = await self.preview()
        self.assertTrue(self.client.plan.await_args.kwargs["shielded"])
        self.client.execute.assert_not_awaited()
        self.chain._ensure_signing.assert_not_called()
        await self.chain.submit_short_close(q["token"], "page-auth")
        self.chain._ensure_signing.assert_called_once_with("page-auth")
        with self.assertRaises(BittensorError):
            await self.chain.submit_short_close(q["token"])
        self.client.execute.assert_awaited_once()
        call = self.client.execute.await_args
        self.assertTrue(call.kwargs["shielded"])
        self.assertIsInstance(call.args[0], CloseShort)
        self.assertEqual(call.args[0].netuid, 28)
        self.assertEqual(call.args[0].rate_tolerance, 0.005)
        self.assertEqual(self.client.plan.await_args.args[0].rate_tolerance, 0.005)
        # 交易面板的平空走另一条路径，传进来的 5% 不生效。
        self.assertEqual(_intent("short", "close", 28, None, "", 0.05).rate_tolerance, 0.005)
        self.assertIs(call.args[1], self.chain.wallet)
        self.assertEqual(journal.history("test")[0]["action"], "close")
        self.assertEqual(journal.history("test")[0]["coldkey"], "alice")

    async def test_close_forces_encryption(self):
        self.assertTrue(LendingChain._open_shielded("short", "close", False))
        self.assertTrue(LendingChain._open_shielded("long", "close", False))
        self.assertFalse(LendingChain._open_shielded("short", "open", False))
        self.assertTrue(LendingChain._open_shielded("short", "open", True))
        self.assertTrue(LendingChain._open_shielded("long", "open", False))

    async def test_replaced_or_missing_position(self):
        for current in (None, {**self.row, "opened_at": 101}, {**self.row, "amount_alpha": "12"}):
            self.client.lending.short_position.return_value = self.row
            q = await self.preview()
            self.client.lending.short_position.return_value = current
            with self.assertRaises(BittensorError):
                await self.chain.submit_short_close(q["token"])
        self.client.execute.assert_not_awaited()

    async def test_stale_context_and_expired_quote(self):
        for attr, value in (("network", "finney"), ("wallet", object())):
            q = await self.preview()
            with patch.object(self.chain, attr, value), self.assertRaises(BittensorError):
                await self.chain.submit_short_close(q["token"])
        q = await self.preview()
        with patch("chain.time.monotonic", return_value=float("inf")), self.assertRaises(BittensorError):
            await self.chain.submit_short_close(q["token"])
        self.client.execute.assert_not_awaited()

    async def test_query_failure_does_not_mean_no_positions(self):
        self.client.lending.short_positions.return_value = None
        with self.assertRaises(BittensorError):
            await self.chain.positions(personal=True)

    def test_short_record_tolerates_missing_overdue(self):
        from bittensor.reads import lending as lending_reads

        view = SimpleNamespace(balance=lambda amount, netuid: amount)
        info = {
            "netuid": 66,
            "position": {
                "q": 1, "proceeds": 2, "collateral": 3, "opened_at": 10,
                "charge_by": 20, "kind": "Lift", "lifted_tao": 2,
            },
            "notional": 2, "rate_bps": 100, "ends_from": 30, "ends_by": 40,
            "custody": "custody",
        }
        row = lending_reads._short_record(view, "alice", info)
        self.assertEqual(row["netuid"], 66)
        self.assertFalse(row["overdue"])


if __name__ == "__main__":
    unittest.main()
