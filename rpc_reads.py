"""只供展示和历史索引使用。交易预检、签名、广播不进入重试队列。"""

import asyncio
import math
import re
import time

from bittensor import Client


class RpcBusy(Exception):
    def __init__(self, delay):
        self.seconds = max(1, math.ceil(delay))
        super().__init__(f"节点繁忙，后台查询已降速，请 {self.seconds} 秒后重试。")


def throttle_delay(exc):
    """仅识别明确的负载限制，不把权限拒绝、额度不足、普通超时当作限流。"""
    if isinstance(exc, RpcBusy):
        return exc.seconds
    text = str(exc).lower()
    status = getattr(exc, "status_code", None)
    if status in (401, 403):
        return None
    if not (status == 429 or "rpc work limit exceeded" in text or "http 429" in text
            or "too many requests" in text or
            (getattr(exc, "policy", None) == "upstream_work" and getattr(exc, "reason", None) == "wait_timeout")):
        return None
    # SDK 当前只解析 retry_after，网关的 retry_after_ms 仍在原始错误里。
    match = re.search(r"""retry_after_ms['"]?\s*[:=]\s*['"]?(\d{1,10})""", text)
    try:
        seconds = float(getattr(exc, "retry_after", None) or 0)
    except (TypeError, ValueError):
        seconds = 0
    return max(1, seconds if math.isfinite(seconds) else 0, int(match[1]) / 1000 if match else 0)


async def collect(*calls):
    """某个查询失败或调用方取消时，停止同批任务，不让剩余查询继续挤占节点。"""
    tasks = [asyncio.ensure_future(call) for call in calls]
    try:
        return await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


class BackgroundReads:
    def __init__(self, primary, trade_lock, alternatives=()):
        self.primary = primary
        self.trade_lock = trade_lock
        self.slots = asyncio.Semaphore(2)
        self.until = 0.0
        self.last_limit = -math.inf
        self.strikes = 0
        self.alternatives = alternatives
        self.backup = None
        self.retired = []
        self.next_probe = 0.0
        self.probe = None

    async def _wait(self):
        while True:
            remaining = self.until - time.monotonic()
            if remaining > 3:
                raise RpcBusy(remaining)
            if remaining <= 0 and not self.trade_lock.locked():
                return
            await asyncio.sleep(max(0.1, remaining))

    def slow_down(self, delay):
        now = time.monotonic()
        # 同一次并发拒绝只计算一档，避免多个任务把等待时间瞬间推到上限。
        if now >= self.until:
            self.strikes = 1 if now - self.last_limit > 60 else min(6, self.strikes + 1)
            self.last_limit = now
        self.until = max(self.until, now + max(delay, min(30, 2 ** (self.strikes - 1))))
        if (self.strikes >= 3 and self.alternatives and self.backup is None
                and now >= self.next_probe and (self.probe is None or self.probe.done())):
            self.next_probe = now + 120
            self.probe = asyncio.create_task(self._connect_backup())

    async def call(self, read):
        async with self.slots:
            for attempt in range(2):
                await self._wait()
                client = self.backup or self.primary
                try:
                    return await read(client)
                except Exception as exc:
                    delay = throttle_delay(exc)
                    if client is self.backup and (isinstance(exc, (ConnectionError, TimeoutError)) or delay is not None):
                        # 不关闭其他正在读取的连接；每个候选最多保留一条，停服时统一释放。
                        self.retired.append(client)
                        self.backup = None
                    if delay is None:
                        raise
                    self.slow_down(delay)
                    if attempt:
                        raise RpcBusy(self.until - time.monotonic()) from exc

    async def _connect_backup(self):
        # 只迁移后续只读流量。保持已创建的委托、交易与回执监听使用原来的连接。
        for endpoint in self.alternatives:
            candidate = None
            try:
                await asyncio.sleep(max(0, self.until - time.monotonic()))
                async with self.slots:
                    await self._wait()
                    async with asyncio.timeout(12):
                        candidate = Client(endpoint)
                        await candidate.connect()
                        genesis = await self.primary._substrate.genesis_hash()
                        if not genesis or await candidate._substrate.genesis_hash() != genesis:
                            continue
                        head = await self.primary._substrate.block_number()
                        if abs(await candidate._substrate.block_number() - head) > 3:
                            continue
                        self.alternatives = tuple(url for url in self.alternatives if url != endpoint)
                        self.backup = candidate
                        self.strikes = 0
                        return
            except Exception:
                continue
            finally:
                if candidate is not None and candidate is not self.backup:
                    try:
                        await candidate.close()
                    except Exception:
                        pass

    async def close(self):
        if self.probe is not None:
            self.probe.cancel()
            await asyncio.gather(self.probe, return_exceptions=True)
        if self.backup is not None:
            await self.backup.close()
        for client in self.retired:
            await client.close()
