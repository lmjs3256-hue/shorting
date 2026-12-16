"""本机解锁回归。只用假钱包、假节点和内存 ASGI 请求。"""

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from bittensor.signing import public_view, resolve_signer

import chain
from chain import BittensorError, LendingChain, WalletLocked


def fake_wallet(address="alice"):
    wallet = Mock()
    fields = dict(ss58_address=address, public_key=b"mock", crypto_type=1)
    wallet.coldkeypub = SimpleNamespace(**fields)
    wallet.get_coldkey.return_value = SimpleNamespace(**fields, sign=Mock())
    wallet.coldkey_file.exists_on_device.return_value = True
    wallet.coldkey_file.is_readable.return_value = True
    wallet.coldkey_file.is_encrypted.return_value = True
    return wallet


class SigningTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.owner, self.signer = fake_wallet(), fake_wallet()
        journal = self.enterContext(patch.object(chain, "journal"))
        journal.active_wallet_name.return_value = "demo"
        journal.wallet_names.return_value = ["demo", "other"]
        self.wallet = self.enterContext(patch.object(chain, "Wallet", return_value=self.owner))
        self.c = LendingChain()
        self.addCleanup(self.c.lock_signing)
        self.wallet.return_value = self.signer
        self.c.network = "test"
        self.client = SimpleNamespace(
            plan=AsyncMock(return_value=Mock(ok=True, to_dict=lambda: {"preview": {}})),
            execute=AsyncMock(return_value=Mock(success=True, extrinsic_id="mock", to_dict=lambda: {})),
        )
        self.c.clients = self.c.writers = {"test": self.client, "finney": self.client}
        self.c.wallets_payload = Mock(return_value={})

    async def unlock(self, minutes=15):
        return await self.c.unlock_signing("demo", "alice", "test", " fake password ", minutes)

    async def test_locked_preview_and_explicit_submit(self):
        args = ("short", "open", 28, "500", 0.05)
        quote = await self.c.preview(*args)
        self.assertEqual((quote["amount"], quote["network"], quote["address"]), ("500", "test", "alice"))
        self.owner.get_coldkey.assert_not_called()
        with self.assertRaises(WalletLocked):
            await self.c.submit(*args)
        auth = await self.unlock()
        self.signer.get_coldkey.assert_called_once_with(" fake password ")
        self.client.execute.assert_not_awaited()
        await self.c.submit(*args, authorization=auth["token"])
        self.assertIs(self.client.execute.await_args.args[1], self.signer.get_coldkey.return_value)
        self.assertTrue(self.client.execute.await_args.kwargs["shielded"])
        self.owner.get_coldkey.assert_not_called()

    async def test_sdk_resolves_in_memory_signer_without_second_unlock(self):
        auth = await self.unlock()
        for action in ("open", "close"):
            await self.c.submit("short", action, 28, "500", 0.05, auth["token"])
            intent, signer = self.client.execute.await_args.args
            self.assertEqual(intent.coldkey_address(signer), "alice")
            self.assertEqual(public_view(signer, intent.signer).ss58_address, "alice")
            self.assertIs(resolve_signer(signer, intent.signer), self.signer.get_coldkey.return_value)
        self.signer.get_coldkey.assert_called_once()

    async def test_timed_unlock_is_scoped_and_cannot_slide(self):
        for minutes in (5, 15, 60, 480):
            with patch.object(chain, "time") as clock:
                clock.monotonic.return_value = 100
                auth = await self.unlock(minutes)
                token = auth["token"]
                self.assertEqual(auth["seconds"], minutes * 60)
                self.assertNotIn(token, repr(self.c._lease))
                self.assertFalse(self.c.signing_status()["signing_ready"])
                self.c.lock_page("other-page")
                with self.assertRaises(WalletLocked):
                    self.c._ensure_signing("other-page")
                clock.monotonic.return_value = 99 + minutes * 60
                self.assertTrue(self.c.signing_status(token)["signing_ready"])
                self.assertIs(self.c._ensure_signing(token), self.signer.get_coldkey.return_value)
                clock.monotonic.return_value += 1
                with self.assertRaises(WalletLocked):
                    self.c._ensure_signing(token)
                self.assertIsNone(self.c._lease)

    async def test_single_use_even_when_sdk_result_unknown(self):
        auth = await self.unlock(0)
        self.assertEqual(auth["seconds"], 120)
        self.assertTrue(self.c.signing_status(auth["token"])["signing_ready"])
        self.client.execute.side_effect = TimeoutError()
        args = ("short", "open", 28, "500", 0.05, auth["token"])
        with self.assertRaises(TimeoutError):
            await self.c.submit(*args)
        with self.assertRaises(WalletLocked):
            await self.c.submit(*args)
        self.client.execute.assert_awaited_once()

    async def test_wrong_password_address_and_duration(self):
        for value in (False, 1, 15.0, 481):
            with self.assertRaises(BittensorError):
                await self.unlock(value)
        self.signer.get_coldkey.assert_not_called()
        self.signer.get_coldkey.side_effect = ValueError("fake password")
        with self.assertRaises(BittensorError) as caught:
            await self.unlock()
        self.assertNotIn("fake password", str(caught.exception))
        self.signer.get_coldkey.side_effect = None
        self.signer.get_coldkey.return_value.ss58_address = "wrong"
        with self.assertRaises(BittensorError):
            await self.unlock()
        self.assertIsNone(self.c._lease)
        self.client.execute.assert_not_awaited()

    async def test_replacement_manual_lock_and_switches(self):
        old = await self.unlock()
        new = await self.unlock()
        self.assertFalse(self.c.signing_status(old["token"])["signing_ready"])
        self.c.lock_page(new["token"])
        self.assertIsNone(self.c._lease)
        await self.unlock()
        await self.c.use("finney")
        self.assertIsNone(self.c._lease)
        await self.c.use("test")
        await self.unlock()
        self.wallet.return_value = fake_wallet("bob")
        with patch.object(chain, "WALLET_NAME", "demo"):
            result = self.c.set_wallet("other")
        self.assertFalse(result["signing_ready"])
        self.assertIsNone(self.c._lease)

    async def test_switch_during_unlock_discards_signer(self):
        async def decrypt(*args):
            await self.c.use("finney")
            await self.c.use("test")
            return self.signer

        with patch("chain.asyncio.to_thread", side_effect=decrypt), self.assertRaises(BittensorError):
            await self.unlock()
        self.assertIsNone(self.c._lease)

    async def test_lock_during_preflight_blocks_execution(self):
        auth = await self.unlock()

        async def plan(*args, **kwargs):
            self.c.lock_page(auth["token"])
            return Mock(ok=True, to_dict=lambda: {})

        self.client.plan.side_effect = plan
        with self.assertRaises(WalletLocked):
            await self.c.submit("short", "open", 28, "500", 0.05, auth["token"])
        self.client.execute.assert_not_awaited()

    async def test_api_no_echo_no_implicit_submit(self):
        # 导入服务时隔离其全局单例；不触发 startup，不打开端口。
        with patch.object(chain, "LendingChain", return_value=self.c):
            import server
        self.enterContext(patch.object(server, "chain", self.c))

        async def post(path, data, token="", origin="http://127.0.0.1:8771"):
            messages = []
            request = asyncio.Queue()
            request.put_nowait({"type": "http.request", "body": json.dumps(data).encode()})

            async def send(message):
                messages.append(message)

            headers = [(b"host", b"127.0.0.1:8771"), (b"origin", origin.encode()),
                       (b"content-type", b"application/json")]
            if token:
                headers.append((b"authorization", f"Bearer {token}".encode()))
            await asyncio.wait_for(server.app({
                "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                "method": "POST", "path": path, "query_string": b"", "headers": headers,
            }, request.get, send), 3)
            body = b"".join(m.get("body", b"") for m in messages)
            self.assertNotIn(b"fake password", body)
            if messages[0]["status"] != 403:
                self.assertEqual(dict(messages[0]["headers"])[b"cache-control"], b"no-store")
            return messages[0]["status"], json.loads(body)

        url = "/api/wallets/unlock"
        payload = dict(name="demo", address="alice", network="test", password="fake password")
        self.assertEqual((await post(url, payload, origin="https://example.org"))[0], 403)
        self.assertEqual((await post(url, {**payload, "minutes": False}))[0], 422)
        self.signer.get_coldkey.side_effect = ValueError("fake password")
        self.assertEqual((await post(url, payload))[0], 400)
        self.signer.get_coldkey.side_effect = None
        status, auth = await post(url, payload)
        self.assertEqual(status, 200)
        token = auth["token"]
        order = dict(wallet="demo", network="test", address="alice", side="short",
                     action="open", netuid=28, amount="500", confirm=True)
        self.assertEqual((await post("/api/submit", order))[0], 423)
        self.assertEqual((await post("/api/submit", {**order, "confirm": False}, token))[0], 400)
        self.assertEqual((await post("/api/submit", {**order, "network": "finney"}, token))[0], 409)
        self.client.execute.assert_not_awaited()
        self.assertEqual((await post("/api/submit", order, token))[0], 200)
        self.assertEqual((await post("/api/wallets/lock", {}, token))[0], 200)
        self.assertEqual((await post("/api/submit", order, token))[0], 423)
        self.client.execute.assert_awaited_once()
        limit = RuntimeError("RPC work limit exceeded: wait_timeout")
        self.client.plan.side_effect = limit
        code, error = await post("/api/preview", order)
        self.assertEqual(code, 429)
        self.assertIn("节点繁忙", error["detail"])
        self.client.plan.side_effect = None
        self.client.execute.reset_mock()
        self.client.execute.side_effect = limit
        _, auth = await post(url, payload)
        code, error = await post("/api/submit", order, auth["token"])
        self.assertEqual(code, 502)
        self.assertIn("不要重复提交", error["detail"])
        self.client.execute.assert_awaited_once()
