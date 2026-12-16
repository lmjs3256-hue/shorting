"""测试网做空 / 借贷 / 做多控制台。只监听本机 8771。"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import journal
from chain import WALLET_NAME, LendingChain, explain, is_chain_error

STATIC = Path(__file__).resolve().parent / "static"
chain = LendingChain()
app = FastAPI(title="Bittensor 测试网借贷")


class NetworkBody(BaseModel):
    network: str


class TradeBody(BaseModel):
    side: str
    action: str
    netuid: int = Field(ge=1, le=65535)
    amount: str | None = None
    tolerance: float = Field(default=0.05, gt=0, le=0.5)
    confirm: bool = False


@app.on_event("startup")
async def startup() -> None:
    await chain.start()


@app.on_event("shutdown")
async def shutdown() -> None:
    await chain.stop()


def _fail(exc: Exception) -> HTTPException:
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
async def status():
    try:
        return await chain.status()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/positions")
async def positions():
    try:
        return await chain.positions()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/market")
async def market(netuid: int):
    try:
        return await chain.market(netuid)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/markets")
async def markets():
    try:
        return await chain.markets()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/open-shorts")
async def open_shorts():
    try:
        return await chain.open_shorts()
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/api/history")
async def history():
    return {"rows": journal.history(chain.network), "network": chain.network, "wallet": WALLET_NAME}


@app.post("/api/preview")
async def preview(body: TradeBody):
    try:
        return await chain.preview(body.side, body.action, body.netuid, body.amount, body.tolerance)
    except Exception as exc:
        raise _fail(exc) from exc


@app.post("/api/submit")
async def submit(body: TradeBody):
    if not body.confirm:
        raise HTTPException(status_code=400, detail="页面没有确认，这笔没有上链。")
    try:
        return await chain.submit(body.side, body.action, body.netuid, body.amount, body.tolerance)
    except Exception as exc:
        raise _fail(exc) from exc


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
