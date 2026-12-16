"""用模拟时钟和内存节点验证限流，不访问真实 RPC。"""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from rpc_reads import BackgroundReads, RpcBusy, collect, throttle_delay


def rejection(ms=66):
    return RuntimeError("RPC endpoint refused the request under its traffic policy: "
                        "RPC work limit exceeded: {'budget': 'runtime_call_unclassified', "
                        f"'policy': 'upstream_work', 'reason': 'wait_timeout', 'retry_after_ms': {ms}}}")


def node(genesis="same", height=100):
    return SimpleNamespace(
        connect=AsyncMock(), close=AsyncMock(),
        _substrate=SimpleNamespace(genesis_hash=AsyncMock(return_value=genesis),
                                   block_number=AsyncMock(return_value=height)),
    )


class RpcTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.now = 100
        self.primary = node()
        self.lock = asyncio.Lock()
        self.reader = BackgroundReads(self.primary, self.lock)
        self.addAsyncCleanup(self.reader.close)
        clock = self.enterContext(patch("rpc_reads.time"))
        clock.monotonic.side_effect = lambda: self.now

    def instant_wait(self):
        async def advance(seconds):
            self.now += seconds

        self.enterContext(patch("rpc_reads.asyncio.sleep", side_effect=advance))

    async def test_limit_retries_read_once_and_shares_backoff(self):
        self.instant_wait()
        read = AsyncMock(side_effect=[rejection(), "ok"])
        self.assertEqual(await self.reader.call(read), "ok")
        self.assertEqual(self.now, 101)
        read = AsyncMock(side_effect=rejection())
        with self.assertRaises(RpcBusy):
            await self.reader.call(read)
        self.assertEqual(read.await_count, 2)
        self.assertEqual(self.now, 103)
        with self.assertRaises(RpcBusy):
            await self.reader.call(read)
        self.assertEqual(read.await_count, 2)

    async def test_retry_after_and_unrelated_errors(self):
        self.assertEqual(throttle_delay(rejection(5500)), 5.5)
        read = AsyncMock(side_effect=rejection(5500))
        with self.assertRaises(RpcBusy) as caught:
            await self.reader.call(read)
        self.assertEqual(caught.exception.seconds, 6)
        read.assert_awaited_once()
        self.now += 6
        for exc in (PermissionError("access denied"), TimeoutError(), ValueError("ShortInterestCapExceeded")):
            call = AsyncMock(side_effect=exc)
            with self.assertRaises(type(exc)):
                await self.reader.call(call)
            call.assert_awaited_once()

    async def test_background_yields_to_trade_and_limits_concurrency(self):
        running = peak = 0

        async def read(client):
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0)
            running -= 1

        async with self.lock:
            batch = asyncio.create_task(collect(*(self.reader.call(read) for _ in range(8))))
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertEqual(peak, 0)
        await asyncio.wait_for(batch, timeout=2)
        self.assertEqual(peak, 2)

    async def test_failed_batch_stops_siblings(self):
        started, cancelled = asyncio.Event(), asyncio.Event()

        async def pending():
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        async def fail():
            await started.wait()
            raise RpcBusy(2)

        with self.assertRaises(RpcBusy):
            await collect(pending(), fail())
        self.assertTrue(cancelled.is_set())

    async def test_fallback_checks_chain_and_lag_without_replacing_writer(self):
        self.instant_wait()
        wrong, stale, good = node("other"), node(height=80), node(height=101)
        self.reader.alternatives = ("wrong", "old", "healthy")
        with patch("rpc_reads.Client", side_effect=[wrong, stale, good]):
            for _ in range(3):
                self.reader.slow_down(1)
                self.now = self.reader.until
            await self.reader.probe
        wrong.close.assert_awaited_once()
        stale.close.assert_awaited_once()
        self.assertIs(self.reader.backup, good)
        self.assertIs(self.reader.primary, self.primary)
        query = AsyncMock(return_value="data")
        await self.reader.call(query)
        query.assert_awaited_once_with(good)
        with self.assertRaises(ConnectionError):
            await self.reader.call(AsyncMock(side_effect=ConnectionError()))
        await self.reader.call(query)
        self.assertIs(query.await_args.args[0], self.primary)
        self.primary.close.assert_not_awaited()
