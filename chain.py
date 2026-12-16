"""借贷控制台。测试网和主网均可下单，主网使用真实资金。"""

from __future__ import annotations

import asyncio
import secrets
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from pathlib import Path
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
from bittensor.signing import Signer

import journal

DEFAULT_WALLET = "test1"
SIDES = ("short", "borrow", "long")
# 兼容旧 import；运行时以当前选中钱包为准。
WALLET_NAME = DEFAULT_WALLET
QUICK_QUOTE_SECONDS = 15
UNLOCK_MINUTES = (0, 5, 15, 60, 480)


class WalletLocked(BittensorError):
    """需要当前页面重新授权，尚未交给 SDK 执行。"""


@dataclass(frozen=True, repr=False)
class SigningLease:
    token: str
    signer: Signer
    owner: Wallet
    network: str
    expires: float
    once: bool


def _load_signer(name: str, address: str, password: str | None) -> Signer:
    """只在独立实例上解锁，不向行情、报价、历史或全局钱包对象泄露签名能力。"""
    wallet = Wallet(name)
    if not wallet.coldkey_file.exists_on_device():
        raise BittensorError("本机缺少签名文件，只有地址不能交易。")
    if wallet.coldkey_file.is_encrypted() and not password:
        raise WalletLocked("钱包已锁定，请输入本机钱包密码。")
    try:
        key = wallet.get_coldkey(password)
        public = wallet.coldkeypub
    except Exception:
        raise BittensorError("解锁失败，请核对本机钱包密码和钱包文件。") from None
    if (key.ss58_address != address or public.ss58_address != address
            or key.public_key != public.public_key or key.crypto_type != public.crypto_type):
        raise BittensorError("本机签名文件和当前钱包地址不一致，已拒绝签名。")
    # SDK 11.3 会将 Wallet 包成新的 WalletSigner，签名时再次读盘问密码。
    # 直接使用 SDK 支持的 Signer 接口，避免二次解密或保存密码。
    return key


@dataclass(frozen=True)
class QuickShortQuote:
    token: str
    expires: float
    network: str
    wallet: Wallet
    netuid: int
    amount: str
    preview: dict


@dataclass(frozen=True)
class ShortCloseQuote:
    token: str
    expires: float
    network: str
    wallet: Wallet
    address: str
    netuid: int
    opened_at: int
    amount_alpha: str
    preview: dict


def _disable_interactive_wallet_prompts() -> None:
    """禁止 SDK 在控制台问密码。

    Windows 上 uvicorn 若挂着控制台，加密 coldkey 会走 msvcrt.getwch()，
    网页端永远等不到，导入/切换表现为一直转圈。
    """

    def _refuse(*_args, **_kwargs):
        raise RuntimeError("需要密码时请在网页里填写，服务端不会在控制台询问。")

    try:
        import bittensor.keyfiles as keyfiles

        keyfiles._prompt_password = _refuse  # type: ignore[assignment]
    except Exception:
        pass
    try:
        import bittensor.masked_input as masked

        masked.masked_input = _refuse  # type: ignore[assignment]
    except Exception:
        pass


_disable_interactive_wallet_prompts()


def wallet_root() -> Path:
    return Path.home() / ".bittensor" / "wallets"


def discover_wallet_names() -> list[str]:
    root = wallet_root()
    if not root.is_dir():
        return []
    names = []
    for path in sorted(root.iterdir()):
        if not path.is_dir():
            continue
        if (path / "coldkey").exists() or (path / "coldkeypub.txt").exists():
            names.append(path.name)
    return names


def wallet_pub_address(name: str) -> str:
    try:
        return Wallet(name).coldkeypub.ss58_address
    except Exception:
        return ""


def _short_ss58(address: str) -> str:
    text = str(address or "").strip()
    if len(text) < 10:
        return text
    return f"{text[:4]}…{text[-4:]}"


def _looks_like_ss58(value: str) -> bool:
    text = str(value or "").strip()
    return len(text) >= 46 and text.startswith("5")


def _read_json_file(path_text: str) -> str:
    """本机读 Talisman JSON。只接受已存在的 .json 文件，限制大小。"""
    raw = str(path_text or "").strip().strip('"')
    if not raw:
        raise BittensorError("请填写 JSON 文件路径，或用文件选择器选文件。")
    path = Path(raw).expanduser()
    try:
        path = path.resolve()
    except Exception as exc:
        raise BittensorError(f"路径无效：{exc}") from exc
    if not path.is_file():
        raise BittensorError(f"找不到文件：{path}")
    if path.suffix.lower() != ".json":
        raise BittensorError("只接受 .json 文件。")
    size = path.stat().st_size
    if size <= 0:
        raise BittensorError("这个 JSON 文件是空的。")
    if size > 2_000_000:
        raise BittensorError("JSON 文件太大，已拒绝读取。")
    try:
        text = path.read_text(encoding="utf-8")
    except Exception as exc:
        raise BittensorError(f"读不了这个文件：{exc}") from exc
    text = text.strip()
    if not text.startswith("{"):
        raise BittensorError("文件内容不是 JSON 对象。请确认是 Talisman 导出的钱包 JSON。")
    return text


def _keypair_from_material(material: str, json_password: str | None = None):
    """从助记词 / 私钥 / Talisman JSON 解出 Keypair。不接受裸地址。"""
    text = str(material or "").strip()
    if not text:
        raise BittensorError("请选择 JSON 文件、填写路径，或粘贴助记词。")
    if _looks_like_ss58(text) and len(text.split()) == 1 and not text.startswith("{"):
        raise BittensorError(
            f"你贴的是地址 {_short_ss58(text)}，不是密钥。"
            "只贴地址创建不了能签名的开仓钱包。"
            "请用 JSON 文件/路径，或粘贴 12/24 词助记词。"
        )
    try:
        from bittensor.sp_core import Keypair
    except Exception as exc:
        raise BittensorError("当前环境没有 Keypair，无法导入。") from exc

    if text.startswith("{"):
        pwd = str(json_password or "")
        if not pwd:
            raise BittensorError(
                "还需要 Talisman 导出这份 JSON 时设置的密码。"
                "这不是私钥；私钥已在 JSON 里，密码只用来解开它。"
            )
        try:
            return Keypair.create_from_encrypted_json(text, pwd), "json"
        except Exception:
            raise BittensorError("JSON 密码不对或文件不是 Talisman 钱包导出。") from None

    words = text.split()
    if len(words) in {12, 15, 18, 21, 24}:
        try:
            return Keypair.create_from_mnemonic(" ".join(words)), "mnemonic"
        except Exception:
            raise BittensorError("助记词无效。") from None

    if text.startswith("0x") and len(text) >= 66:
        try:
            return Keypair.create_from_private_key(text), "private_key"
        except Exception:
            raise BittensorError("私钥无效。") from None

    if len(text) in {64, 66} and all(
        ch in "0123456789abcdefABCDEF" for ch in text.removeprefix("0x")
    ):
        try:
            hex_key = text if text.startswith("0x") else "0x" + text
            return Keypair.create_from_private_key(hex_key), "private_key"
        except Exception:
            raise BittensorError("私钥无效。") from None

    # 有的导出是 seed hex
    if len(text) >= 64 and " " not in text and not text.startswith("5"):
        try:
            return Keypair.create_from_seed(text), "seed"
        except Exception:
            pass

    raise BittensorError(
        "无法识别。请贴 12/24 个助记词，或 Talisman 导出的 JSON，或 0x 私钥。"
        "不要只贴冷钱包地址。"
    )


def resolve_wallet_name(raw: str) -> str:
    """接受本机钱包文件夹名，或完整/缩写 SS58（匹配到本机公钥）。"""
    text = str(raw or "").strip()
    if not text:
        raise BittensorError("请填写本机钱包名称，例如 test1、VIP。")
    root = wallet_root()
    if (root / text).is_dir():
        return text
    discovered = discover_wallet_names()
    catalog: list[tuple[str, str]] = []
    for name in discovered:
        address = wallet_pub_address(name)
        if address:
            catalog.append((name, address))
    if _looks_like_ss58(text):
        for name, address in catalog:
            if address == text:
                return name
        available = "、".join(
            f"{name}（{_short_ss58(address)}）" for name, address in catalog
        ) or "（本机 wallets 目录是空的）"
        raise BittensorError(
            f"本机没有地址 {_short_ss58(text)} 对应的钱包。"
            f"新增要填文件夹名（如 test1 / VIP），不要只贴地址。"
            f"当前本机可用：{available}。"
            f"若要用 {_short_ss58(text)} 开仓，先把这把冷钥导入 ~/.bittensor/wallets。"
        )
    # 允许贴后四位匹配唯一公钥
    if len(text) <= 8:
        hits = [name for name, address in catalog if address.lower().endswith(text.lower())]
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            raise BittensorError(
                f"后几位 {text} 对应多个钱包：{'、'.join(hits)}。请填完整文件夹名。"
            )
    available = "、".join(
        f"{name}（{_short_ss58(address)}）" for name, address in catalog
    ) or "（本机 wallets 目录是空的）"
    raise BittensorError(
        f"本机没有钱包目录 {root / text}。"
        f"请填文件夹名，例如 test1 / VIP；也可以贴本机已有钱包的完整地址。"
        f"当前本机可用：{available}。"
    )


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

# 链上平仓事件。主动是持有人自己关，强制是抵押被利息扣光，到期是到了期限由链关掉。
# 最后一项是买回花费的 TAO 字段。开空价格 = 开仓卖出所得 / 数量，平仓价格 = 买回花费 / 数量。
CLOSE_EVENTS = {
    "PositionClosed": ("short", "voluntary", "alpha", "refund", "tao", "cost"),
    "ShortDefaulted": ("short", "forced", "alpha_bought", "", "tao", "tao_spent"),
    "ShortExpired": ("short", "expiry", "alpha_bought", "refund", "tao", "tao_spent"),
    "ShortSettledOnDissolution": ("short", "dissolution", "", "refund", "tao", ""),
    "BuyLongClosed": ("long", "voluntary", "alpha_sold", "collateral_returned", "alpha", ""),
    "BuyLongDefaulted": ("long", "forced", "lifted_alpha", "alpha_refunded", "alpha", ""),
    "BuyLongExpired": ("long", "expiry", "lifted_alpha", "alpha_refunded", "alpha", ""),
    "LongClosed": ("borrow", "voluntary", "lifted_alpha", "collateral_returned", "alpha", ""),
    "LongDefaulted": ("borrow", "forced", "lifted_alpha", "alpha_refunded", "alpha", ""),
    "LongExpired": ("borrow", "expiry", "lifted_alpha", "alpha_refunded", "alpha", ""),
    "LongSettledOnDissolution": ("borrow", "dissolution", "", "refund", "tao", ""),
}
CLOSE_LOOKBACK = 80_000
CLOSE_BATCH = 48


class _ScanPruned(Exception):
    pass


def _pruned(exc: Exception) -> bool:
    text = f"{type(exc).__name__} {exc}".lower()
    return "discard" in text or "state already" in text


def _iso_ms(moment: Any) -> str:
    if moment is None or moment == "":
        return ""
    return datetime.fromtimestamp(int(moment) / 1000, timezone.utc).isoformat(timespec="seconds")


def _amount(value: Any, netuid: int, unit: str) -> str:
    if value is None or value == "":
        return ""
    token = 0 if unit == "tao" else netuid
    return format(Balance.from_rao(int(value), token).decimal, "f")


def _unit_price(tao: str, alpha: str) -> str:
    if not tao or not alpha:
        return ""
    base = Decimal(alpha)
    if base == 0:
        return ""
    return format(Decimal(tao) / base, "f")


def _close_row(network: str, number: int, closed_at: str, ev: dict, spec: tuple) -> dict | None:
    side, method, size_key, refund_key, refund_unit, cost_key = spec
    attrs = ev.get("attributes") or {}
    if not isinstance(attrs, dict):
        return None
    who = str(attrs.get("who") or "")
    netuid = attrs.get("netuid")
    if not who or netuid is None:
        return None
    netuid = int(netuid)
    alpha = _amount(attrs.get(size_key), netuid, "alpha") if size_key else ""
    if refund_key:
        refund = _amount(attrs.get(refund_key), netuid, refund_unit)
        if refund == "":
            refund = "0"
    else:
        refund = "0" if refund_unit == "tao" else ""
    cost = _amount(attrs.get(cost_key), netuid, "tao") if cost_key else ""
    return {
        "network": network,
        "block": number,
        "event_index": int(ev.get("event_index") or 0),
        "closed_at": closed_at,
        "side": side,
        "method": method,
        "netuid": netuid,
        "coldkey": who,
        "alpha": alpha,
        "refund": refund,
        "refund_unit": refund_unit,
        "close_price": _unit_price(cost, alpha),
    }


def _open_row(network: str, number: int, ev: dict) -> dict | None:
    attrs = ev.get("attributes") or {}
    if not isinstance(attrs, dict):
        return None
    who = str(attrs.get("who") or "")
    netuid = attrs.get("netuid")
    collateral = attrs.get("collateral")
    if not who or netuid is None or collateral is None:
        return None
    netuid = int(netuid)
    alpha = _amount(attrs.get("q"), netuid, "alpha") if attrs.get("q") is not None else ""
    proceeds = _amount(attrs.get("proceeds"), netuid, "tao") if attrs.get("proceeds") is not None else ""
    return {
        "network": network,
        "block": number,
        "event_index": int(ev.get("event_index") or 0),
        "coldkey": who,
        "netuid": netuid,
        "collateral": _amount(collateral, netuid, "tao"),
        "proceeds": proceeds,
        "alpha": alpha,
        "entry_price": _unit_price(proceeds, alpha),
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
        active = journal.active_wallet_name(DEFAULT_WALLET)
        names = journal.wallet_names(DEFAULT_WALLET)
        if active not in names:
            names.insert(0, active)
            journal.save_wallet_names(names)
        self.wallet_name = active
        self.wallet = Wallet(active)
        self.network = "finney"
        self.clients: dict[str, Client] = {}
        self.writers: dict[str, Client] = {}
        self.write_lock = asyncio.Lock()
        self._quick_quote: QuickShortQuote | None = None
        self._close_quote: ShortCloseQuote | None = None
        self._names: dict[str, dict] = {}
        self._markets: dict[str, dict] = {}
        self._markets_at: dict[str, float] = {}
        self._index_task: asyncio.Task | None = None
        self._seeded: set[str] = set()
        self._index_lock = asyncio.Lock()
        self._lease: SigningLease | None = None
        self._lock_timer: asyncio.TimerHandle | None = None
        self._lock_epoch = 0
        self._unlock_lock = asyncio.Lock()

    def lock_signing(self) -> None:
        self._lock_epoch += 1
        self._lease = None
        if self._lock_timer is not None:
            self._lock_timer.cancel()
            self._lock_timer = None

    def _authorized(self, token: str) -> bool:
        lease = self._lease
        if lease is None:
            return False
        if lease.owner is not self.wallet or lease.network != self.network or time.monotonic() >= lease.expires:
            self.lock_signing()
            return False
        return token.isascii() and secrets.compare_digest(lease.token, token)

    def signing_status(self, token: str = "") -> dict:
        keyfile = self.wallet.coldkey_file
        present = keyfile.exists_on_device() and keyfile.is_readable()
        encrypted = present and keyfile.is_encrypted()
        return {
            "signing_available": present,
            "wallet_encrypted": encrypted,
            "signing_ready": present and (not encrypted or self._authorized(token)),
        }

    async def unlock_signing(
        self, name: str, address: str, network: str, password: str, minutes: int,
    ) -> dict:
        if type(minutes) is not int or minutes not in UNLOCK_MINUTES or not password:
            raise BittensorError("请输入本机钱包密码并选择有效的解锁时长。")
        if (name, address, network) != (self.wallet_name, self.address, self.network):
            raise BittensorError("钱包或网络已变更，请重新核对。")
        if self._unlock_lock.locked():
            raise BittensorError("正在解锁，请勿重复提交。")
        async with self._unlock_lock:
            epoch, owner = self._lock_epoch, self.wallet
            if not owner.coldkey_file.is_encrypted():
                raise BittensorError("本机钱包未加密，无需密码。")
            signer = await asyncio.to_thread(_load_signer, name, address, password)
            if epoch != self._lock_epoch or self.wallet is not owner or self.network != network:
                raise BittensorError("解锁已取消，钱包或网络已变更。")
            self.lock_signing()
            seconds = minutes * 60 if minutes else 120
            token = secrets.token_urlsafe(32)
            self._lease = SigningLease(token, signer, owner, network, time.monotonic() + seconds, minutes == 0)
            self._lock_timer = asyncio.get_running_loop().call_later(seconds, self.lock_signing)
            return {"token": token, "seconds": seconds, "once": minutes == 0}

    def lock_page(self, token: str) -> None:
        if self._authorized(token):
            self.lock_signing()

    def _ensure_signing(self, token: str = "") -> Signer:
        # 最后一道校验在 execute 前；报价和轮询不能消费单次授权或续期。
        if self._authorized(token):
            lease = self._lease
            assert lease is not None
            if lease.once:
                self.lock_signing()
            return lease.signer
        if self.wallet.coldkey_file.is_encrypted():
            raise WalletLocked("钱包未解锁或授权已过期，未提交。请重新解锁后确认。")
        return _load_signer(self.wallet_name, self.address, None)

    def wallets_payload(self) -> dict:
        saved = journal.wallet_names(DEFAULT_WALLET)
        discovered = discover_wallet_names()
        rows = []
        for name in saved:
            rows.append(
                {
                    "name": name,
                    "address": wallet_pub_address(name),
                    "active": name == self.wallet_name,
                    "on_disk": name in discovered,
                }
            )
        return {
            "active": self.wallet_name,
            "address": self.address,
            "items": rows,
            "discovered": [
                {"name": name, "address": wallet_pub_address(name)}
                for name in discovered
                if name not in saved
            ],
        }

    def add_wallet(self, name: str) -> dict:
        name = resolve_wallet_name(name)
        root = wallet_root() / name
        if not (root / "coldkey").exists() and not (root / "coldkeypub.txt").exists():
            raise BittensorError(f"钱包 {name} 目录里没有 coldkey / coldkeypub。")
        names = journal.wallet_names(DEFAULT_WALLET)
        if name not in names:
            names.append(name)
            journal.save_wallet_names(names)
        return self.set_wallet(name)

    def import_wallet(
        self,
        *,
        material: str | None = None,
        json_path: str | None = None,
        expected_address: str | None = None,
        name: str | None = None,
        json_password: str | None = None,
        coldkey_password: str | None = None,
    ) -> str:
        """用助记词 / 私钥 / Talisman JSON 文件路径在本机创建可签名钱包。光贴地址做不到。"""
        text = str(material or "").strip()
        path_text = str(json_path or "").strip().strip('"')
        expect = str(expected_address or "").strip()
        if path_text:
            text = _read_json_file(path_text)
        if not text:
            raise BittensorError(
                "请选择 Talisman JSON 文件、填写本机 JSON 路径，或粘贴助记词。"
                "只贴地址创建不了能开仓的钱包。"
            )
        if _looks_like_ss58(text) and len(text.split()) == 1 and not text.startswith("{"):
            raise BittensorError(
                f"你贴的是地址 {_short_ss58(text)}。"
                "地址只是公钥，生成不了签名文件。"
                "请用 JSON 文件/路径导入，或粘贴助记词；"
                "地址可以填到「核对地址」里用来验对。"
            )

        is_json = text.startswith("{")
        json_pwd = str(json_password or "")
        password = str(coldkey_password or "") or None
        if is_json and not json_pwd:
            raise BittensorError(
                "还需要 Talisman 导出这份 JSON 时设置的密码（不是私钥）。"
            )

        # 先解出地址用于命名/核对；真正落盘只用 SDK 的 json= 路径，不再拆私钥。
        if is_json:
            try:
                from bittensor.sp_core import Keypair
                probe = Keypair.create_from_encrypted_json(text, json_pwd)
            except Exception:
                raise BittensorError("JSON 密码不对或文件不是 Talisman 钱包导出。") from None
            address = str(getattr(probe, "ss58_address", "") or "")
            kind = "json"
        else:
            keypair, kind = _keypair_from_material(text, json_password)
            address = str(getattr(keypair, "ss58_address", "") or "")
        if not address:
            raise BittensorError("这份密钥解不出地址。")
        if expect and expect != address:
            raise BittensorError(
                f"密钥对应 {_short_ss58(address)}，和核对地址 {_short_ss58(expect)} 不一致。"
            )

        wallet_name = str(name or "").strip()
        if not wallet_name:
            wallet_name = f"lend_{address[-4:]}"
        if any(sep in wallet_name for sep in ("/", "\\", ":", "\x00")):
            raise BittensorError("钱包名称不能包含路径符号。")
        root = wallet_root() / wallet_name
        if root.exists() and (root / "coldkey").exists():
            if not password and Wallet(wallet_name).coldkey_file.is_encrypted():
                raise BittensorError("不能用未加密文件覆盖加密钱包，请填写本机钱包密码或换一个钱包名。")
            existing = wallet_pub_address(wallet_name)
            if existing and existing != address:
                raise BittensorError(
                    f"本机已有钱包名 {wallet_name}，地址是 {_short_ss58(existing)}，"
                    f"和这份密钥 {_short_ss58(address)} 不是同一把。请换个名称。"
                )

        # 本机 coldkey：有密码就带密码写入，没有就不加密。
        # 绝不走交互式 getpass，否则 uvicorn 会卡死，页面一直转圈。
        wallet = Wallet(wallet_name)
        write_kwargs: dict[str, Any] = {
            "use_password": bool(password),
            "coldkey_password": password,
            "save_coldkey_to_env": False,
            "overwrite": True,
            "suppress": True,
        }
        if kind == "json":
            write_kwargs["json"] = (text, json_pwd)
        elif kind == "mnemonic":
            write_kwargs["mnemonic"] = text
        elif kind == "seed":
            write_kwargs["seed"] = text
        else:
            write_kwargs["private_key"] = text
        try:
            wallet.regenerate_coldkey(**write_kwargs)
        except Exception:
            raise BittensorError("写入本机钱包失败，请核对钱包文件、密码和目录权限。") from None

        # 补一个不加密 hotkey，避免后续 status/借贷路径读 hotkeypub 崩掉。
        try:
            hotkey_path = root / "hotkeys" / "default"
            if not hotkey_path.exists():
                wallet.create_new_hotkey(
                    use_password=False,
                    overwrite=False,
                    suppress=True,
                )
        except Exception:
            pass

        written = wallet_pub_address(wallet_name)
        if written and written != address:
            raise BittensorError(
                f"写入后地址是 {_short_ss58(written)}，和密钥 {_short_ss58(address)} 不一致。"
            )

        # 仅在主事件循环确认未超时后再切换钱包、撤销旧授权。
        return wallet_name

    def set_wallet(self, name: str) -> dict:
        name = str(name or "").strip()
        if not name:
            raise BittensorError("请选择钱包。")
        names = journal.wallet_names(DEFAULT_WALLET)
        if name not in names:
            raise BittensorError("这个钱包还没加入列表，先点新增。")
        wallet = Wallet(name)
        try:
            address = wallet.coldkeypub.ss58_address
        except Exception as exc:
            raise BittensorError(f"读不到钱包 {name} 的公钥：{exc}") from exc
        journal.set_active_wallet_name(name)
        self.lock_signing()
        self.wallet = wallet
        self.wallet_name = name
        self._quick_quote = None
        self._close_quote = None
        global WALLET_NAME
        WALLET_NAME = name
        self._markets.pop(self.network, None)
        self._markets_at.pop(self.network, None)
        return {
            "wallet": name,
            "address": address,
            **self.signing_status(),
            "wallets": self.wallets_payload(),
        }

    def remove_wallet(self, name: str) -> dict:
        name = str(name or "").strip()
        names = journal.wallet_names(DEFAULT_WALLET)
        if name not in names:
            raise BittensorError("列表里没有这个钱包。")
        if name == self.wallet_name:
            raise BittensorError("不能删当前正在用的开仓地址，先切换到别的。")
        journal.save_wallet_names([item for item in names if item != name])
        return self.wallets_payload()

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
        try:
            await self._ensure("finney")
            self.network = "finney"
        except Exception:
            await self._ensure("test")
            self.network = "test"
        self._index_task = asyncio.create_task(self._index_closes())

    async def stop(self) -> None:
        self.lock_signing()
        if self._index_task is not None:
            self._index_task.cancel()
            try:
                await self._index_task
            except asyncio.CancelledError:
                pass
        seen: set[int] = set()
        for client in (*self.clients.values(), *self.writers.values()):
            if id(client) in seen:
                continue
            seen.add(id(client))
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
        if network != self.network:
            self.lock_signing()
            self._quick_quote = None
            self._close_quote = None
        self.network = network

    @property
    def address(self) -> str:
        return self.wallet.coldkeypub.ss58_address

    @property
    def hotkey(self) -> str:
        try:
            return self.wallet.hotkeypub.ss58_address
        except Exception:
            return ""

    async def status(self, token: str = "") -> dict:
        client = self.read
        assert client is not None
        # 链上 RPC 卡住时不能拖死整站，否则导入后的刷新会一直转圈。
        try:
            balance, block, params = await asyncio.wait_for(
                asyncio.gather(
                    client.balances.get(self.address),
                    client._substrate.block_number(),
                    client.lending.lending_params(),
                ),
                timeout=12,
            )
            params = plain(params)
            free_tao = plain(balance)
            shorting = params["shorting_enabled"]
            borrowing = params["longing_enabled"]
            longing = params["buy_longing_enabled"]
            min_notional = params["lending"]["min_notional_tao"]
        except Exception:
            free_tao = None
            block = None
            shorting = borrowing = longing = None
            min_notional = None
        return {
            "network": self.network,
            "read_only": False,
            "wallet": self.wallet_name,
            "address": self.address,
            "hotkey": self.hotkey,
            **self.signing_status(token),
            "wallets": self.wallets_payload(),
            "free_tao": free_tao,
            "block": block,
            "shorting_enabled": shorting,
            "borrowing_enabled": borrowing,
            "longing_enabled": longing,
            "min_notional_tao": min_notional,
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

    async def my_shorts(self) -> dict:
        """只按当前钱包完整地址查空仓，不依赖全网仓位或本机下单记录。"""
        network, wallet, address = self.network, self.wallet, self.address
        client = self.read
        block, positions = await asyncio.gather(
            client._substrate.block_number(), client.lending.short_positions(address),
        )
        if positions is None:
            raise BittensorError("未获取到空仓数据，请刷新重试。")
        semaphore = asyncio.Semaphore(3)

        async def one(position):
            row = plain(position)
            if row["coldkey"] != address:
                raise BittensorError("空仓地址不匹配，请重新查询。")
            async with semaphore:
                row = await self._short_row(row, block, client, network, use_entry=False)
            row["entry_price"] = _unit_price(row["proceeds_tao"], row["amount_alpha"])
            row["spot_price"] = _unit_price(row["debt_value_tao"], row["amount_alpha"])
            return row

        rows = await asyncio.gather(*(one(row) for row in positions))
        if network != self.network or wallet is not self.wallet:
            raise BittensorError("网络或钱包已变更，请刷新空单。")
        scan = journal.close_scan(network)
        return {
            "network": network, "wallet": self.wallet_name, "address": address, "block": block,
            "shorts": sorted(rows, key=lambda row: row["opened_at"], reverse=True),
            "closed": journal.list_closes(network, limit=100, short_owner=address),
            "catching_up": scan is None or not scan["done_back"],
        }

    async def _short_row(self, row: dict, block: int, client: Client, network: str, *, use_entry=True) -> dict:
        netuid = int(row["netuid"])
        quote: dict | None = None
        quote_error = ""
        try:
            quote = plain(await client.lending.quote_close_short(netuid, row["coldkey"]))
        except Exception as exc:
            quote_error = explain(exc)
        refund = _num((quote or {}).get("refund_tao"))
        collateral = _num(row.get("collateral_tao"))
        pnl = refund - collateral if quote else None
        saved = journal.entry(network, "short", netuid) if use_entry else None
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
            alpha = _num(row["alpha"])
            current = alpha * spot
            row["spot_price"] = format(spot, "f") if spot > 0 else ""
            if row["side"] == "short" and alpha > 0:
                row["entry_price"] = format(opened / alpha, "f")
            else:
                row["entry_price"] = ""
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

    async def closes(self) -> dict:
        network = self.network
        client = self.clients[network]
        rows = journal.list_closes(network)
        await self._fill_names(client, {int(row["netuid"]) for row in rows}, network)
        names = self._names.get(network, {})
        for row in rows:
            row["name"] = names.get(int(row["netuid"]), "")
            row["mine"] = row["coldkey"] == self.address
            row["network"] = network
        scan = journal.close_scan(network)
        block = await client._substrate.block_number()
        return {
            "network": network,
            "block": block,
            "rows": rows,
            "catching_up": scan is None or not scan["done_back"],
            "back_next": None if scan is None else scan["back_next"],
            "floor": None if scan is None else scan["floor"],
            "done_back": False if scan is None else scan["done_back"],
        }

    async def _index_closes(self) -> None:
        while True:
            caught_up = False
            try:
                caught_up = await self._index_close_batch()
            except asyncio.CancelledError:
                raise
            except Exception:
                await asyncio.sleep(4)
                continue
            await asyncio.sleep(4 if caught_up else 0.25)

    async def _index_close_batch(self) -> bool:
        if self.write_lock.locked():
            return True
        network = self.network
        client = self.clients.get(network)
        if client is None:
            return True
        async with self._index_lock:
            await self._seed_known_closes(client, network)
            head = await client._substrate.block_number()
            scan = journal.close_scan(network)
            if scan is None:
                scan = {
                    "forward_next": head + 1,
                    "back_next": head,
                    "floor": max(1, head - CLOSE_LOOKBACK),
                    "done_back": False,
                    "rescan_next": head,
                    "price_next": head,
                }
            if scan["forward_next"] <= head:
                start = scan["forward_next"]
                end = min(head, start + CLOSE_BATCH - 1)
                await self._scan_close_range(client, network, start, end)
                scan["forward_next"] = end + 1
                self._store_scan(network, scan)
                journal.fill_short_pnl(network, self._pnl_floor(scan))
                return False
            if scan.get("price_next", scan["back_next"]) > scan["back_next"]:
                end = scan["price_next"]
                start = max(scan["back_next"] + 1, end - CLOSE_BATCH + 1)
                await self._scan_close_range(client, network, start, end)
                scan["price_next"] = start - 1
                self._store_scan(network, scan)
                journal.fill_short_pnl(network, scan["price_next"] + 1)
                return False
            if scan["rescan_next"] > scan["back_next"]:
                end = scan["rescan_next"]
                start = max(scan["back_next"] + 1, end - CLOSE_BATCH + 1)
                await self._scan_close_range(client, network, start, end)
                scan["rescan_next"] = start - 1
                self._store_scan(network, scan)
                journal.fill_short_pnl(network, scan["rescan_next"] + 1)
                return False
            if scan["done_back"] or scan["back_next"] < scan["floor"]:
                scan["done_back"] = True
                self._store_scan(network, scan)
                journal.fill_short_pnl(network, self._pnl_floor(scan))
                return True
            end = scan["back_next"]
            start = max(scan["floor"], end - CLOSE_BATCH + 1)
            try:
                await self._scan_close_range(client, network, start, end)
            except _ScanPruned:
                scan["back_next"] = start
                scan["floor"] = start
                scan["done_back"] = True
                self._store_scan(network, scan)
                return True
            scan["back_next"] = start - 1
            scan["done_back"] = scan["back_next"] < scan["floor"]
            self._store_scan(network, scan)
            journal.fill_short_pnl(network, self._pnl_floor(scan))
            return bool(scan["done_back"])

    def _store_scan(self, network: str, scan: dict) -> None:
        journal.save_close_scan(
            network,
            scan["forward_next"],
            scan["back_next"],
            scan["floor"],
            scan["done_back"],
            scan["rescan_next"],
            scan.get("price_next", scan["back_next"]),
        )

    def _pnl_floor(self, scan: dict) -> int:
        if scan["rescan_next"] > scan["back_next"]:
            return scan["rescan_next"] + 1
        return scan["back_next"] + 1

    async def _seed_known_closes(self, client: Client, network: str) -> None:
        if network in self._seeded:
            return
        self._seeded.add(network)
        pairs = journal.short_action_pairs(network)
        blocks = set(journal.action_blocks(network))
        for open_block, close_block in pairs:
            blocks.add(open_block)
            blocks.add(close_block)
        closes: list[dict] = []
        opens: list[dict] = []
        for number in sorted(blocks):
            try:
                found_closes, found_opens = await self._closes_in_block(client, network, number)
            except Exception:
                continue
            closes.extend(found_closes)
            opens.extend(found_opens)
        journal.save_closes(closes)
        journal.save_short_opens(opens)
        journal.apply_known_short_pnl(network, pairs)

    async def _scan_close_range(self, client: Client, network: str, start: int, end: int) -> None:
        semaphore = asyncio.Semaphore(6)

        async def one(number: int):
            async with semaphore:
                try:
                    return await self._closes_in_block(client, network, number)
                except _ScanPruned:
                    return None

        parts = await asyncio.gather(*(one(number) for number in range(start, end + 1)))
        closes: list[dict] = []
        opens: list[dict] = []
        pruned = False
        for part in parts:
            if part is None:
                pruned = True
            else:
                closes.extend(part[0])
                opens.extend(part[1])
        journal.save_closes(closes)
        journal.save_short_opens(opens)
        if pruned:
            raise _ScanPruned

    async def _closes_in_block(self, client: Client, network: str, number: int) -> tuple[list[dict], list[dict]]:
        try:
            block_hash = await client._substrate.block_hash(number)
            events = await client._substrate.events(block_hash) if block_hash else []
        except Exception as exc:
            if _pruned(exc):
                raise _ScanPruned from exc
            raise
        found = []
        opens = []
        for ev in events or []:
            if ev.get("module_id") != "Lending":
                continue
            if ev.get("event_id") == "PositionOpened":
                opened = _open_row(network, number, ev)
                if opened:
                    opens.append(opened)
            spec = CLOSE_EVENTS.get(ev.get("event_id") or "")
            if spec:
                found.append((ev, spec))
        if not found:
            return [], opens
        try:
            moment = await client._substrate.query("Timestamp", "Now", [], block_hash)
        except Exception:
            moment = None
        closed_at = _iso_ms(moment)
        rows = []
        for ev, spec in found:
            row = _close_row(network, number, closed_at, ev, spec)
            if row:
                rows.append(row)
        return rows, opens

    async def preview(self, side: str, action: str, netuid: int, amount: str | None, tolerance: float) -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在上链，等它完成再报价。")
        # 开仓、平仓都走 MevShield；平仓按要求强制加密，不能改成明文。
        shielded = True
        async with self.write_lock:
            network, wallet = self.network, self.wallet
            intent = _intent(side, action, netuid, amount, self.hotkey, tolerance)
            plan = await self.write.plan(intent, wallet, shielded=shielded)
            if network != self.network or wallet is not self.wallet:
                raise BittensorError("网络或钱包已变更，请重新报价。")
        body = plan.to_dict()
        body["network"] = network
        body["amount"] = amount
        body["labels"] = {key: PREVIEW_LABEL.get(key, key) for key in (body.get("preview") or {})}
        body["side"] = side
        body["action"] = action
        body["netuid"] = netuid
        body["side_label"] = SIDE_LABEL[side]
        body["shielded"] = shielded
        body["wallet"] = self.wallet_name
        body["address"] = self.address
        body["reasons"] = explain_plan(body)
        return body

    async def _check_short(self, network, wallet, address, netuid, opened_at, amount_alpha):
        if network != self.network or wallet is not self.wallet or address != self.address:
            raise BittensorError("网络或钱包已变更，请刷新空单。")
        current = plain(await self.read.lending.short_position(netuid, address))
        if network != self.network or wallet is not self.wallet or address != self.address:
            raise BittensorError("网络或钱包已变更，请刷新空单。")
        if (not current or current["coldkey"] != address or current["netuid"] != netuid
                or current["opened_at"] != opened_at or current["amount_alpha"] != amount_alpha):
            raise BittensorError("原空单已平仓或已变更，请刷新后重新核对。")

    async def preview_short_close(
        self, network: str, address: str, netuid: int, opened_at: int, amount_alpha: str,
    ) -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在处理，请稍后再报价。")
        async with self.write_lock:
            self._close_quote = None
            wallet = self.wallet
            await self._check_short(network, wallet, address, netuid, opened_at, amount_alpha)
            intent = CloseShort(netuid=netuid, rate_tolerance=0.05)
            plan = await self.write.plan(intent, wallet, shielded=True)
            if network != self.network or wallet is not self.wallet:
                raise BittensorError("网络或钱包已变更，请刷新空单。")
            body = plan.to_dict()
            if not plan.ok:
                raise BittensorError(" ".join(explain_plan(body)) or "平仓报价未通过。")
            quote = ShortCloseQuote(
                secrets.token_urlsafe(24), time.monotonic() + 30, network, wallet,
                address, netuid, opened_at, amount_alpha, body,
            )
            self._close_quote = quote
            return {
                "token": quote.token, "preview": body["preview"], "fee_tao": body.get("fee_tao"),
            }

    async def submit_short_close(self, token: str, authorization: str = "") -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在处理，请勿重复提交。")
        async with self.write_lock:
            q = self._close_quote
            if not q or q.token != token or time.monotonic() >= q.expires:
                raise BittensorError("平仓报价已失效，请重新报价。")
            self._close_quote = None
            await self._check_short(q.network, q.wallet, q.address, q.netuid, q.opened_at, q.amount_alpha)
            if time.monotonic() >= q.expires:
                raise BittensorError("平仓报价已失效，请重新报价。")
            intent = CloseShort(netuid=q.netuid, rate_tolerance=0.05)
            return await self._execute("short", "close", q.netuid, intent, q.preview, authorization)

    async def quick_short_preview(self, netuid: int, exposure: Decimal, auto_shrink: bool = False) -> dict:
        """只读预报价。敞口按现价折算，额度按实际卖出所得判断。"""
        if self.write_lock.locked():
            raise BittensorError("上一笔还在处理，请稍后刷新报价。")
        network, wallet, client = self.network, self.wallet, self.write
        self._quick_quote = None
        context = {"network": network, "wallet": self.wallet_name, "address": self.address, "netuid": netuid}
        market, params, position = await asyncio.gather(
            client.lending.lending_market(netuid),
            client.lending.lending_params(),
            client.lending.short_position(netuid, self.address),
        )
        if self.network != network or self.wallet is not wallet:
            raise BittensorError("网络或钱包已变更，请刷新报价。")
        if position is not None:
            raise BittensorError(f"当前钱包在 SN{netuid} 已有空仓，不能重复开空。")
        if not market or market.get("is_dissolving"):
            raise BittensorError(f"SN{netuid} 不存在或正在解散。")
        if params["shorting_enabled"] is not True:
            raise BittensorError("当前网络未开放做空。")
        minimum = Decimal(plain(params["lending"]["min_notional_tao"]))
        if exposure < minimum:
            raise BittensorError(f"当前最小仓位为 {minimum} TAO。")
        spot = Decimal(plain(market["spot_price"]))
        room = Decimal(plain(market["short_room_tao"]))
        if not spot.is_finite() or spot <= 0 or not room.is_finite() or room < 0:
            raise BittensorError("未读到有效价格或额度，请刷新报价。")
        insufficient = {
            **context, "status": "insufficient_room", "room_tao": str(room),
            "message": f"SN{netuid} 额度不足，剩余 {room} TAO，最小仓位 {minimum} TAO。",
        }
        # 额度限制的是卖出所得；缩单时保守地把目标敞口也限制到剩余额度。
        target = min(exposure, room) if auto_shrink else exposure
        if room == 0 or target < minimum:
            return insufficient
        unit = Decimal("0.000000001")
        alpha = (target / spot).quantize(unit, rounding=ROUND_UP if target == minimum else ROUND_DOWN)
        if alpha <= 0:
            raise BittensorError("折算后不足最小 α 单位。")
        amount = format(alpha, "f")
        intent = OpenShort(netuid=netuid, alpha=amount, rate_tolerance=0.05)
        async with self.write_lock:
            if self.network != network or self.wallet is not wallet:
                raise BittensorError("网络或钱包已变更，请刷新报价。")
            try:
                plan = await client.plan(intent, wallet, shielded=True)
            except ChainError as exc:
                if exc.name == "ShortInterestCapExceeded":
                    return insufficient
                raise
            if self.network != network or self.wallet is not wallet:
                raise BittensorError("网络或钱包已变更，请刷新报价。")
            body = plan.to_dict()
            if not plan.ok:
                raise BittensorError(" ".join(explain_plan(body)) or "报价未通过。")
            preview = body["preview"]
            proceeds = Decimal(preview["proceeds_tao"])
            collateral = Decimal(preview["collateral_tao"])
            if not proceeds.is_finite() or proceeds <= 0 or not collateral.is_finite() or collateral <= 0:
                raise BittensorError("卖出所得或抵押报价无效。")
            if proceeds > room:
                return insufficient
            quote = QuickShortQuote(
                secrets.token_urlsafe(24), time.monotonic() + QUICK_QUOTE_SECONDS,
                network, wallet, netuid, amount, body,
            )
            self._quick_quote = quote
            return {
                **context, "status": "ready", "exposure_tao": str(target),
                "shrunk": target < exposure,
                "token": quote.token, "valid_seconds": QUICK_QUOTE_SECONDS,
                "amount": amount, "room_tao": str(room),
                "proceeds_tao": str(proceeds), "collateral_tao": str(collateral),
                "fee_tao": body.get("fee_tao"),
            }

    async def submit_quick_short(self, token: str, authorization: str = "") -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在处理，请勿重复提交。")
        async with self.write_lock:
            quote = self._quick_quote
            if not quote or quote.token != token or time.monotonic() >= quote.expires:
                raise BittensorError("抢额报价已失效，请刷新后重新确认。")
            self._quick_quote = None
            if self.network != quote.network or self.wallet is not quote.wallet:
                raise BittensorError("网络或钱包已变更，请刷新报价。")
            # 固定已确认的数量和抵押；SDK execute 仍会执行链上预检。
            intent = OpenShort(
                netuid=quote.netuid, alpha=quote.amount, rate_tolerance=0.05,
                collateral=quote.preview["preview"]["collateral_tao"],
            )
            return await self._execute("short", "open", quote.netuid, intent, quote.preview, authorization)

    async def submit(self, side: str, action: str, netuid: int, amount: str | None,
                     tolerance: float, authorization: str = "") -> dict:
        if self.write_lock.locked():
            raise BittensorError("上一笔还在上链。")
        async with self.write_lock:
            network, wallet = self.network, self.wallet
            intent = _intent(side, action, netuid, amount, self.hotkey, tolerance)
            plan = await self.write.plan(intent, wallet, shielded=True)
            if self.network != network or self.wallet is not wallet:
                raise BittensorError("网络或钱包已变更，请重新报价。")
            preview = plan.to_dict()
            if not plan.ok:
                raise BittensorError(" ".join(explain_plan(preview)) or "报价没有通过，没有上链。")
            return await self._execute(side, action, netuid, intent, preview, authorization)

    async def _execute(self, side: str, action: str, netuid: int, intent, preview: dict, authorization: str) -> dict:
        """调用方持有 write_lock。按提交时的网络记账。"""
        network = self.network
        signer = self._ensure_signing(authorization)
        self._quick_quote = None
        self._close_quote = None
        result = await self.write.execute(
            intent, signer, shielded=True,
            wait_for_inclusion=True, wait_for_finalization=False,
        )
        payload = result.to_dict()
        detail = {"preview": preview.get("preview"), "fee_tao": payload.get("fee_tao"), "message": payload.get("message")}
        journal.record_action(
            network, action, side, netuid,
            success=bool(result.success), extrinsic_id=result.extrinsic_id, detail=detail,
        )
        if result.success and action == "open":
            journal.remember_open(network, side, netuid, preview.get("preview") or {})
        if result.success and action == "close":
            journal.forget(network, side, netuid)
        if not result.success:
            raise BittensorError(payload.get("message") or "上链失败。")
        self._markets.pop(network, None)
        self._markets_at.pop(network, None)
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
