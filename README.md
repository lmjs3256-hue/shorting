# Bittensor 做空控制台

本地网页，用来在 Bittensor 测试网和主网查看借贷仓位、报价、开空和平空。默认打开的是测试网。主网要在左侧点「主网」后才会连接。

页面地址：<http://127.0.0.1:8771>

## 启动

双击 `start.bat`。它使用本机已装好的环境：

`D:\lend-venv\Scripts\python.exe`

浏览器会打开控制台。只监听本机，不对外网开放。

左上角显示当前网络。绿灯表示这条链的接口已经连上，红灯表示这次连接失败。

## 钱包

控制台固定使用钱包 `test1`。

- 冷钥：`5FbJ6JqLF2EDsjqzLEbzFHfhf1qsc3hzDLWSt4XHcqZ5tug3`
- 热钥：`5F6RTqra4t7UMt9r4oHwbJzjJnbukMT1uRSeSuPMsxVocM6F`
- 创建时没有设置密码

页面上的地址只显示头 4 位和尾 4 位，例如 `5FbJ…tug3`。点「复制」得到完整地址。

这个钱包是为测试网建的。主网上它的可用余额可能是 0，这时开空会被拒绝，原因是抵押金不够。不要把有真实资金的钱包助记词放进这个目录。

## 网络

| | 测试网 | 主网 |
|---|---|---|
| 开关 | 左侧「测试网」 | 左侧「主网」 |
| 节点 | `wss://test.finney.opentensor.ai:443` | 先连 `wss://entrypoint-finney.opentensor.ai:443` |
| 下单 | 可以开空、平空 | 可以开空、平空，花的是真实 TAO |
| 列表和记录 | 只显示测试网 | 只显示主网 |

两条链的未平仓和本机开平仓记录分开保存，切换时先清空再加载，迟到的另一条链结果不会写进当前列表。

主网官方入口限制同一来源在 10 秒内新建太多 WebSocket，超过会回 HTTP 429。控制台对主网只建一条连接，读写共用。官方入口被拒后，会等 11 秒再试 `wss://lite.chain.opentensor.ai:443`，仍失败再用 `wss://lite.sub.latent.to:443`。

## 页面

**开仓。** 选择子网、方向、数量，先看报价，再确认上链。做空可以填卖出的 alpha，也可以填 TAO 敞口，两边按当前价格换算。真正提交的是 alpha 数量。加密单要等出块人解密，通常大约半分钟。可用 TAO、开空金额、敞口和盈亏显示两位小数。

**未平仓。** 当前网络上还没平的做空、借贷和做多。子网名称读链上当前身份，格式是 `28 · SayGM`。点表头排序，再点一次换方向：子网、开空金额、剩余额度、盈亏、开仓时间。

**可交易子网。** 池子、价格、还能做空、还能借贷。点一行会回到开仓页并带上编号。

**记录。** 只记从这页在当前网络提交过的开仓和平仓。

## 盈亏怎么算

做空的盈亏按 TAO 敞口：

开仓时卖出得到的 TAO，减去这笔 alpha 现在的市值。

价格下跌，结果是正数。价格上涨，结果是负数。保留两位小数。

借贷和做多相反：锁定的 alpha 现在值多少 TAO，减去当时借入的 TAO。

开仓页上的「浮动盈亏」和「现在全平大约退回」是另一口径：按现在平仓能退回的 TAO，减去仍锁着的抵押。平仓只能整笔，不能按比例平。

## 环境

已验证的组合：

- Windows
- Python 3.13
- `bittensor==11.3.11.dev74`（测试网索引上的开发版，正式版当时还没有借贷）

安装示例：

```text
python -m venv D:\lend-venv
D:\lend-venv\Scripts\python.exe -m pip install fastapi uvicorn
D:\lend-venv\Scripts\python.exe -m pip install --index-url https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ "bittensor==11.3.11.dev74"
```

`bittensor-core` 这一版没有 Windows 预编译包。本机是在已有的 Rust 和 Visual Studio 生成工具上编译的，并去掉了在 Windows 上编不过的 `pq-prover`。换机器时要准备 C++ 编译环境和 Rust。编不过时，借贷命令本身不受影响，受影响的是后量子钱包迁移。

## 不要提交的文件

`data/` 里的本机账本、钱包助记词、私钥和 `.env` 不进仓库。
