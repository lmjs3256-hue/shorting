"""离线验证未平仓额度的批量读取、失败回退和重复请求合并。"""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from bittensor.balance import Balance

from chain import LendingChain
from rpc_reads import BackgroundReads, RpcBusy


def market(netuid):
    return {
        "cap_room": 1_500_000_000 + netuid,
        "long_cap_room": 2_500_000_000 + netuid,
        "spot_price": {"bits": 2**64 // 4},
    }


class OpenShortTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        chain = self.chain = LendingChain.__new__(LendingChain)
        chain.network = "finney"
        chain._open_tasks = {}
        self.batch_calls = []
        self.individual = AsyncMock(side_effect=lambda netuid: {
            "short_room_tao": Balance.from_rao(1_500_000_000 + netuid),
            "long_room_tao": Balance.from_rao(2_500_000_000 + netuid),
            "spot_price": 0.25,
        })

        async def request_batch(requests):
            self.batch_calls.append(len(requests))
            return ["0x00"] * len(requests)

        conn = SimpleNamespace(
            get_chain_head=AsyncMock(return_value="0xabc"),
            _runtimes=SimpleNamespace(codec_at=AsyncMock(return_value=object())),
            _session=SimpleNamespace(request_batch=request_batch),
        )
        node = SimpleNamespace(
            _substrate=SimpleNamespace(raw=conn),
            lending=SimpleNamespace(lending_market=self.individual),
        )
        chain._readers = {"finney": BackgroundReads(node, asyncio.Lock())}

    async def test_batches_twenty_subnets_and_matches_individual_values(self):
        netuids = set(range(1, 62))
        counter = {"n": 0}

        def decode(*_args, **_kwargs):
            counter["n"] += 1
            return market(counter["n"])

        with patch("bittensor._transport.runtime_api.encode_runtime_api_params", return_value="00"), \
                patch("bittensor._transport.runtime_api.decode_runtime_api_result", side_effect=decode):
            rooms = await self.chain._rooms(self.chain._readers["finney"], netuids)
        self.assertEqual(self.batch_calls, [20, 20, 20, 1])
        self.assertEqual(len(rooms), 61)
        self.individual.assert_not_awaited()
        expected = await self.chain._rooms_one_by_one(self.chain._readers["finney"], sorted(netuids))
        self.assertEqual(rooms, expected)

    async def test_batch_failure_falls_back_to_individual_reads(self):
        async def broken(_requests):
            raise RuntimeError("batch unsupported")

        self.chain._readers["finney"].primary._substrate.raw._session.request_batch = broken
        with patch("bittensor._transport.runtime_api.encode_runtime_api_params", return_value="00"):
            rooms = await self.chain._rooms(self.chain._readers["finney"], {3, 7})
        self.assertEqual(self.individual.await_count, 2)
        self.assertEqual(rooms[3]["short"], format(Balance.from_rao(1_500_000_003).decimal, "f"))
        self.assertEqual(rooms[7]["spot"], "0.25")

    async def test_rate_limit_does_not_fall_back(self):
        async def busy(_requests):
            raise RpcBusy(5)

        self.chain._readers["finney"].primary._substrate.raw._session.request_batch = busy
        with patch("bittensor._transport.runtime_api.encode_runtime_api_params", return_value="00"):
            with self.assertRaises(RpcBusy):
                await self.chain._rooms(self.chain._readers["finney"], {3})
        self.individual.assert_not_awaited()

    def test_long_position_uses_lifted_alpha_for_quantity(self):
        self.chain._names = {"finney": {}}
        self.chain.wallet = SimpleNamespace(coldkeypub=SimpleNamespace(ss58_address="me"))
        value = {
            "lifted_tao": 130_341_133_475,
            "lifted_alpha": 26_719_762_771_272,
            "collateral": 114_824_498_775_897,
            "opened_at": 100,
        }
        row = self.chain._book_row("long", (1, "holder"), value, 110)
        self.assertEqual(row["alpha"], format(Balance.from_rao(26_719_762_771_272, 1).decimal, "f"))
        self.assertNotEqual(row["alpha"], format(Balance.from_rao(114_824_498_775_897, 1).decimal, "f"))
        old = self.chain._book_row("long", (1, "holder"), {**value, "alpha_bought": 5_000_000_000}, 110)
        self.assertEqual(old["alpha"], format(Balance.from_rao(5_000_000_000, 1).decimal, "f"))

    def test_borrow_quantity_uses_lifted_alpha_and_short_keeps_q(self):
        self.chain._names = {"finney": {}}
        self.chain.wallet = SimpleNamespace(coldkeypub=SimpleNamespace(ss58_address="me"))
        borrow = self.chain._book_row("borrow", (3, "holder"), {
            "lifted_tao": 2_000_000_000, "lifted_alpha": 4_000_000_000,
            "collateral": 9_000_000_000, "opened_at": 1,
        }, 2)
        self.assertEqual(borrow["alpha"], format(Balance.from_rao(4_000_000_000, 3).decimal, "f"))
        short = self.chain._book_row("short", (3, "holder"), {
            "q": 14_912_000_000, "proceeds": 249_884_062, "collateral": 761_622_090,
            "lifted_alpha": 1, "opened_at": 1,
        }, 2)
        self.assertEqual(short["alpha"], format(Balance.from_rao(14_912_000_000, 3).decimal, "f"))

    async def test_overlapping_full_reads_share_one_query(self):
        started, release = asyncio.Event(), asyncio.Event()
        calls = 0

        async def slow(*, index_only=False):
            nonlocal calls
            calls += 1
            started.set()
            await release.wait()
            return {"network": "finney", "rows": [], "index_only": index_only}

        self.chain._open_shorts = slow
        first = asyncio.create_task(self.chain.open_shorts())
        await started.wait()
        second = asyncio.create_task(self.chain.open_shorts())
        await asyncio.sleep(0)
        first.cancel()
        release.set()
        result = await second
        self.assertEqual(calls, 1)
        self.assertEqual(result["network"], "finney")
        with self.assertRaises(asyncio.CancelledError):
            await first


if __name__ == "__main__":
    unittest.main()
