"""测试网做空 / 借贷 / 做多控制台。只监听本机 8771。"""

from __future__ import annotations

import asyncio
import math
from decimal import Decimal
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, SecretStr
from starlette.middleware.trustedhost import TrustedHostMiddleware

import journal
from chain import LendingChain, WalletLocked, explain, is_chain_error
from rpc_reads import RpcBusy, throttle_delay

STATIC = Path(__file__).resolve().parent / "static"
chain = LendingChain()
app = FastAPI(title="Bittensor 测试网借贷")
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])


@app.middleware("http")
async def local_console(request: Request, call_next):
    if request.method == "POST":
        origin = request.headers.get("origin")
        if origin and origin != f"http://{request.headers.get('host')}":
            return JSONResponse({"detail": "仅允许本机控制台操作。"}, status_code=403)
        if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
            return JSONResponse({"detail": "仅接受 JSON 请求。"}, status_code=415)
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    if request.url.path in ("/", "/static/index.html"):
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
        )
    return response


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    # FastAPI 默认会在校验失败时回显 input，钱包相关请求不得回显。
    if request.url.path.startswith("/api/wallets/"):
        return JSONResponse({"detail": "钱包参数无效，请核对后重试。"}, status_code=422)
    return await request_validation_exception_handler(request, exc)


def _authorization(request: Request) -> str:
    value = request.headers.get("authorization", "")
    return value[7:] if value.startswith("Bearer ") else ""


class NetworkBody(BaseModel):
    network: str


class WalletBody(BaseModel):
    name: str


class UnlockBody(WalletBody):
    address: str
    network: str
    password: SecretStr
    minutes: int = Field(default=15, strict=True)


class WalletImportBody(BaseModel):
    material: SecretStr | None = None
    json_path: str | None = None
    expected_address: str | None = None
    name: str | None = None
    json_password: SecretStr | None = None
    coldkey_password: SecretStr | None = None


class TradeBody(BaseModel):
    side: str
    action: str
    netuid: int = Field(ge=1, le=65535)
    amount: str | None = None
    hotkey: str | None = Field(default=None, max_length=64)
    tolerance: float = Field(default=0.05, gt=0, le=0.5)
    confirm: bool = Field(default=False, strict=True)
    shielded: bool = Field(default=True, strict=True)


class SubmitBody(TradeBody):
    wallet: str
    address: str
    network: str
    max_collateral_alpha: str | None = Field(default=None, max_length=32)


class QuickShortBody(BaseModel):
    netuid: int = Field(ge=1, le=65535, strict=True)
    exposure_tao: Decimal = Field(default=Decimal("10"), gt=0, max_digits=20, decimal_places=9)
    auto_shrink: bool = Field(default=False, strict=True)
    shielded: bool = Field(default=True, strict=True)


class QuickConfirmBody(BaseModel):
    token: str = Field(min_length=1)
    confirm: bool = Field(default=False, strict=True)


class ShortCloseBody(BaseModel):
    network: str
    address: str
    netuid: int = Field(ge=1, le=65535, strict=True)
    opened_at: int = Field(ge=0, strict=True)
    amount_alpha: str = Field(min_length=1)


@app.on_event("startup")
async def startup() -> None:
    await chain.start()


@app.on_event("shutdown")
async def shutdown() -> None:
    await chain.stop()


def _fail(exc: Exception, *, submitting: bool = False) -> HTTPException:
    if isinstance(exc, WalletLocked):
        return HTTPException(status_code=423, detail=str(exc))
    delay = throttle_delay(exc)
    if delay is not None:
        # 交易接口受到限制也要让后台让路，但绝不重试提交。
        if not isinstance(exc, RpcBusy):
            reader = chain._readers.get(chain.network)
            if reader:
                reader.slow_down(delay)
        if submitting:
            # 不向提交请求附加 Retry-After，避免调用方误把提交当作可重试查询。
            return HTTPException(status_code=502, detail="节点限流，交易结果待核实。请先查仓位和链上记录，不要重复提交。")
        return HTTPException(status_code=429, detail="节点繁忙，请稍后重试。", headers={"Retry-After": str(math.ceil(delay))})
    status = 400 if is_chain_error(exc) else 500
    return HTTPException(status_code=status, detail=explain(exc))


@app.post("/api/network")
async def set_network(body: NetworkBody):
    try:
        await chain.use(body.network)
        return await chain.status()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/status")
async def status(request: Request):
    try:
        return await chain.status(_authorization(request))
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/positions")
async def positions():
    try:
        return await chain.positions()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/market")
async def market(netuid: int, collateral: bool = False):
    try:
        return await chain.market(netuid, collateral)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/long-capacity")
async def long_capacity(netuid: int, hotkey: str):
    try:
        return await chain.long_capacity(netuid, hotkey)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="额度测算超时，可直接输入金额报价。") from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/markets")
async def markets(refresh: bool = False):
    try:
        return await chain.markets(refresh=refresh)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/open-shorts")
async def open_shorts(index_only: bool = False):
    try:
        return await chain.open_shorts(index_only=index_only)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/history")
async def history():
    return {
        "rows": journal.history(chain.network),
        "network": chain.network,
        "wallet": chain.wallet_name,
    }


@app.get("/api/closes")
async def closes():
    try:
        return await chain.closes()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/wallets")
async def wallets():
    try:
        return chain.wallets_payload()
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/wallets/unlock")
async def unlock_wallet(body: UnlockBody):
    try:
        return await asyncio.wait_for(chain.unlock_signing(
            body.name, body.address, body.network, body.password.get_secret_value(), body.minutes,
        ), timeout=25)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="解锁超时，未授权。") from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/wallets/lock")
async def lock_wallet(request: Request):
    chain.lock_page(_authorization(request))
    return {"locked": True}


@app.post("/api/wallets/add")
async def add_wallet(body: WalletBody):
    try:
        return chain.add_wallet(body.name)
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/wallets/import")
async def import_wallet(body: WalletImportBody):
    try:
        # 解密/写盘放线程里，并设上限，避免卡死整个 8771。
        name = await asyncio.wait_for(
            asyncio.to_thread(
                chain.import_wallet,
                material=body.material.get_secret_value() if body.material else None,
                json_path=body.json_path,
                expected_address=body.expected_address,
                name=body.name,
                json_password=body.json_password.get_secret_value() if body.json_password else None,
                coldkey_password=body.coldkey_password.get_secret_value() if body.coldkey_password else None,
            ),
            timeout=45,
        )
        return chain.add_wallet(name)
    except asyncio.TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail="导入超时（45 秒）。请确认 Talisman 导出密码填对，并用桌面快捷方式重开 8771 后再试。",
        ) from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/wallets/select")
async def select_wallet(body: WalletBody):
    try:
        return chain.set_wallet(body.name)
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/wallets/remove")
async def remove_wallet(body: WalletBody):
    try:
        return chain.remove_wallet(body.name)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/my-shorts")
async def my_shorts():
    try:
        return await asyncio.wait_for(chain.positions(personal=True), timeout=20)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="持仓查询超时，请刷新重试。") from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/my-shorts/preview")
async def preview_short_close(body: ShortCloseBody):
    try:
        return await asyncio.wait_for(chain.preview_short_close(**body.model_dump()), timeout=20)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="平仓报价超时，未提交。") from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/my-shorts/submit")
async def submit_short_close(body: QuickConfirmBody, request: Request):
    if not body.confirm:
        raise HTTPException(status_code=400, detail="请先确认加密平仓。")
    try:
        return await chain.submit_short_close(body.token, _authorization(request))
    except Exception as exc:
        raise _fail(exc, submitting=True) from exc


@app.post("/api/quick-short/preview")
async def quick_short_preview(body: QuickShortBody):
    try:
        return await asyncio.wait_for(
            chain.quick_short_preview(body.netuid, body.exposure_tao, body.auto_shrink, body.shielded),
            timeout=12,
        )
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="抢额报价超时，未下单，请刷新报价。") from exc
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/quick-short/submit")
async def quick_short_submit(body: QuickConfirmBody, request: Request):
    if not body.confirm:
        raise HTTPException(status_code=400, detail="请先确认开空。")
    try:
        return await chain.submit_quick_short(body.token, _authorization(request))
    except Exception as exc:
        raise _fail(exc, submitting=True) from exc


@app.post("/api/preview")
async def preview(body: TradeBody):
    try:
        return await chain.preview(
            body.side, body.action, body.netuid, body.amount, body.tolerance, body.hotkey, body.shielded,
        )
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/submit")
async def submit(body: SubmitBody, request: Request):
    if not body.confirm:
        raise HTTPException(status_code=400, detail="页面没有确认，这笔没有上链。")
    if (body.wallet, body.address, body.network) != (chain.wallet_name, chain.address, chain.network):
        raise HTTPException(status_code=409, detail="钱包或网络已变化，请重新报价。")
    try:
        return await chain.submit(
            body.side, body.action, body.netuid, body.amount, body.tolerance,
            _authorization(request), body.hotkey, body.max_collateral_alpha, body.shielded,
        )
    except Exception as exc:
        raise _fail(exc, submitting=True) from exc


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
