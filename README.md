# FreeHub · 免费大模型 API 聚合网关

把免费大模型 API 聚合为一个 **OpenAI 兼容入口**：多供应商路由、失败自动回退、每日免费额度保护、用量可视化，并自带一个类 ChatGPT 的网页对话界面。

- 当前已接入（均为用户提供密钥）：
  - **AMD Radeon Cloud · Token Factory**（优先）—— `DeepSeek-V4.1-Flash` 等 16 个模型，每日 **$5 额度** + 60 RPM，按量计费（输入 $0.28 / 输出 $0.56 每百万 tokens）
  - **Inferaft**（回退）—— 免费档 `deepseek-v4.1-flash`，无需订阅，每天免费 **5,000,000 tokens**
  - **AetherComputee** —— 免费档 `deepseek-v4.1-flash`，每天需在控制台领取 500 万 tokens。
  - **Fortytwo Network**（候选，预付费）—— 3 个模型（DeepSeek V4.1 Flash 1214 / Qwen4-35B-A3B / Laser Blue），按量预付费 credits、无免费模型；2026-12-24 11:03 实测 `/v1/models` 200，但对话返回 `402 insufficient_quota`（账户余额为 0），充值后自动可用
  - **Zro（MoonMath.ai）**（免费回退）—— `zro/deepseek-v4.1-flash`，[官方接口文档](https://zro.moonmath.ai/docs/api)
  - **100milionseek**（免费回退）—— `hms/deepseek-v4.1-flash-free`，[官方接口文档](https://100milionseek.top/docs)
  - **TokenRouter**（免费回退）—— `deepseek/deepseek-v4.1-flash-1214-free`，[官方接口文档](https://www.tokenrouter.com/docs/tokenrouter-feature-guide/)
- 供应商目录：**27 家**（含 8 家已配置密钥的供应商），含免费额度、注册要求与本次自动注册探测结果
- 自动路由：`auto` 默认选择 `deepseek-v4.1-flash`，默认优先真实对话响应较快的供应商
- 网关地址：`http://127.0.0.1:8790/v1`（本机回环，仅本机可访问）
- 控制台：`http://127.0.0.1:8790`

---

仅使用免费线路时，将请求设为 `"model": "free"`，按 auto 候选链筛选目录中明确标记免费的模型。指定模型时可加 `"_hub": {"freeOnly": true}`。两种写法均支持 `/v1/chat/completions` 和 `/v1/messages`。无可用免费候选时返回 HTTP 429 和 `free_providers_unavailable`。实际免费额度以供应商账户为准。普通 `auto` 仍允许付费候选。

在 `/api/route?model=free` 查看候选、负载和近期表现。相同免费等级、可用状态及推理适配等级下，评分越低越优先。执行 `node scripts/routing-test.mjs` 可用本地模拟上游验证回退和断流。

## 1. 快速开始

macOS 常驻模式（Node.js 20+，零第三方依赖）：

```bash
cd ~/Desktop/my-projects/llm-aggregator
bash scripts/install-hot-service.sh
```

登录 macOS 后，LaunchAgent `com.freehub.aggregator` 自动启动并守护网关，入口固定为 `http://127.0.0.1:8790`。退出 WorkBuddy、终端或编辑器后，服务继续运行。修改 `public/` 后校验并独立发布静态资源，通常约 1–2 秒，从原入口刷新页面即可看到，无需等待模型请求结束。修改 `server/`、`.env`、`data/catalog.json` 或 `package.json` 时先独立验证新后端，再暂存新请求、等待旧请求结束后切换，避免持续请求让部署一直排不上。访问 `/api/health` 可查看当前 `release`、`backend` 及 `updating`。验证失败时继续使用最近成功的版本，更新记录在 `~/Library/Application Support/FreeHub/service.log`。运行时凭证和用量账本继续写入项目的 `data/`。

`npm start` 可独立启动网关，`npm run dev` 用于前台开发。常驻模式运行时直接访问原入口。修改常驻脚本后重新执行安装命令以更新 LaunchAgent 使用的副本。

配置在 `.env`：

```ini
PORT=8790
HOST=127.0.0.1
INFERAFT_API_KEY=rl_...            # Inferaft 上游密钥（首次启动写入 data/runtime.json）
INFERAFT_DAILY_FREE_TOKENS=5000000 # Inferaft 每日免费 token 保护阈值
AMD_RADEON_API_KEY=rc-...          # AMD Radeon Cloud 密钥（Base URL https://developer.amd.com.cn/radeon/api/v1）
AMD_DAILY_USD=5                    # AMD 每日美元额度保护阈值（对应响应头 x-ratelimit-limit-user-daily-usd）
AETHERCOMPUTE_API_KEY=ae_live_...  # AetherComputee 密钥（Base URL https://api.aethercomputee.com/v1）
FORTYTWO_API_KEY=sk-ft-v2-...      # Fortytwo Network 密钥（Base URL https://api.fortytwo.network/v1；预付费 credits，账户余额为 0 时返回 402）
TOKENROUTER_API_KEY=sk-...         # TokenRouter 密钥（Base URL https://api.tokenrouter.com/v1；免费模型 deepseek/deepseek-v4.1-flash-1214-free）
```

> 常驻入口固定为 8790。独立运行模式会从配置端口开始寻找空闲端口。

---

## 2. 目录结构

```
llm-aggregator/
├── .env / .env.example          # 端口与上游密钥
├── .secrets/                    # 本机凭证（权限 700/600，已 gitignore）
│   ├── mailbox.json             # 自动注册的邮箱凭证（tempmail.plus 邮箱 + epin 密码）
│   ├── accounts.json            # 统一账号密码（用于供应商注册尝试）
│   └── *-state.json             # 注册探测时的浏览器会话快照
├── data/
│   ├── catalog.json             # 供应商目录（额度/注册要求/模型/探测结果）
│   ├── runtime.json             # 运行时状态：供应商密钥、网关密钥、健康检查、设置（600 权限）
│   └── usage.json               # 用量账本：按天聚合 + 最近 500 条请求日志（不存对话正文）
├── server/
│   ├── index.mjs                # HTTP 入口（/v1 网关、/api 管理、静态资源）
│   ├── gateway.mjs              # 路由、回退、并发/限速、额度保护、SSE 用量解析
│   ├── api.mjs                  # 网关接口与管理接口实现
│   ├── runtime.mjs / store.mjs  # 运行时状态与原子 JSON 持久化
│   ├── usage.mjs                # 用量账本与配额统计
│   └── config.mjs               # .env 解析与路径
├── public/                      # 前端（原生 ESM，无构建步骤）
│   ├── index.html / styles.css  # 外壳与设计系统
│   ├── app.js                   # 路由、对话页（流式渲染、思考过程、本地会话）
│   ├── pages.js                 # 总览 / 供应商 / 模型 / 用量 / 日志 / 文档 / 设置
│   ├── ui.js                    # 图标、格式化、API 客户端、Toast、Modal
│   └── markdown.js              # 轻量 Markdown 渲染（先转义 HTML，防 XSS）
├── scripts/
│   ├── smoke.mjs                # 冒烟测试
│   ├── mail.mjs                 # tempmail.plus 收信工具
│   ├── ui-*.mjs                 # Playwright 页面冒烟/交互测试
│   └── reg/                     # 各供应商注册流程探测脚本（留档）
└── shots/                       # 探测与界面截图（留档）
```

---

## 3. 网关接口（OpenAI 兼容）

所有 `/v1/*` 请求需携带网关密钥（在「接入文档」或「设置」页复制；本机 curl 不带密钥也放行，方便调试）：

```
Authorization: Bearer sk-hub-...
```

供应商页可编辑、删除和调整任意供应商的位置，在手动模式下，位置决定同一模型的路由顺序。速度优先时，同类候选按最近 6 小时的对话耗时中位数排序，流式比较首字，非流式比较完整响应。优先使用有免费额度的候选，少量正常请求用于复测其它线路，得分相同或都缺少样本时保留列表顺序。可在设置里切回手动。编辑模型时用“原始模型 ID = 统一模型名”建立映射。
请求体按实际发送给上游的 UTF-8 JSON 字节数检查，达到供应商已知上限（100milionseek 免费计划为 2,000,000 字节）时跳过该线路。上游返回 413 或等价的 body_too_large 错误时自动尝试下一家，所有可尝试线路均受阻时保留具体错误。不会截断图片或对话内容。

### 3.1 `GET /v1/models`

返回 `auto` 和去重后的统一模型 ID，例如 `deepseek-v4.1-flash`。普通响应和流式增量都返回统一模型名。旧客户端仍可用 `供应商/模型` 精确指定一家。

### 3.2 `POST /v1/chat/completions`

请求体与 OpenAI Chat Completions 一致，额外支持：

| 字段 | 说明 |
| --- | --- |
| `model` | `auto`（按候选链自动路由：`deepseek-v4.1-flash` 先 AMD Radeon Cloud 后 Inferaft）、canonical 名（`deepseek-v4.1-flash`，所有已接入该模型的供应商按优先级候选）、`供应商/模型`（`amd-radeon/DeepSeek-V4.1-Flash`、`inferaft/deepseek-v4.1-flash`，强制指定） |
| `stream` | `true` 时返回 SSE；网关会自动附加 `stream_options.include_usage=true` 以精确记账 |
| `reasoning_effort` | `auto`（或省略）、`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。例如 `"reasoning_effort": "high"` |

响应头：

| Header | 含义 |
| --- | --- |
| `X-Hub-Provider` / `X-Hub-Model` | 实际命中的供应商与上游模型名 |
| `X-Hub-Attempts` / `X-Hub-Fallback` | 总尝试次数 / 是否发生回退 |
| `X-Hub-Latency-Ms` / `X-Hub-Request-Id` | 端到端耗时 / 请求 ID（与日志对应） |

上游若返回限流响应头（AMD 的 `x-ratelimit-limit-user-daily-usd / remaining / used / reset / limit-user-rpm`），网关会写入 `runtime.quotaSnapshot` 并在总览/用量页展示上游剩余额度与 RPM。

流式响应保留 SSE 格式（`data: {...}` / `data: [DONE]`），首段有效输出之前的上游错误可自动回退。思考内容统一可从 `choices[].delta.reasoning_content`（非流式为 `choices[].message.reasoning_content`）读取，旧字段保留。

#### DeepSeek V4.1 Flash 思考档位

| 供应商 | 使用的上游参数 |
| --- | --- |
| [AMD Radeon Cloud](https://amd-aim.github.io/radeon-cloud-docs/models/deepseek-v4-1-flash/) | `reasoning_effort`，支持全部七档 |
| [Fortytwo](https://fortytwo-f43ac997.mintlify.app/agents/deepseek-harness) | `reasoning_effort`，文档支持全部七档 |
| [Zro](https://zro.moonmath.ai/docs/models/deepseek-v4.1-flash) | `reasoning_effort`，支持 `none / low / high / max` |
| [Inferaft](https://inferaft.com/docs) | `chat_template_kwargs.enable_thinking`，`none` 关闭，其余显式档位开启 |
| [100milionseek](https://100milionseek.top/docs) | `reasoning_effort`，实测 `none / high` |
| [AetherComputee](https://aethercomputee.com/docs) | `reasoning_effort`，模型列表声明 `none / low / medium / high` |

网关将请求换算成上游支持的最接近档位，并在 `X-Hub-Reasoning-Requested` 和 `X-Hub-Reasoning-Applied` 响应头返回请求值和实际发送的档位。`on` 表示上游仅支持开启，`unverified` 表示该模型的档位支持尚未核实。速度优先模式下，同一免费条件中优先选择能精确匹配的线路，再比较速度。旧的开关写法仍兼容。

### 3.3 `POST /v1/messages`（Anthropic Messages 轻量兼容）

把 Anthropic 格式的 `system + messages` 转成 OpenAI 格式后走同一套路由；非流式返回标准 `message` 结构，流式透传 OpenAI SSE（仅作基础兼容，复杂工具调用请直接用 Inferaft 原生 `/v1/messages`）。

### 3.4 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid_api_key` | 401 | 网关密钥缺失/错误 |
| `invalid_body` | 400 | 缺少 `messages` 或格式错误 |
| `model_not_found` | 404 | 模型不存在或所属供应商未接入 |
| `provider_not_connected` | 400 | `provider/model` 指定的供应商未填写密钥 |
| `subscription_required` | 402 | 上游要求订阅/余额（如 Inferaft 的非免费模型），可回退时不会直接暴露 |
| `quota_exhausted` | 429 | 该供应商今日免费额度已达保护阈值，网关跳过 |
| `free_daily_busy` | 429 | 上游免费通道繁忙，网关已自动退避重试仍失败 |
| `hub_concurrency_limit` | 429 | 本地并发已满 |
| `all_failed` / `upstream_error` | 502 | 所有候选失败，响应体 `attempts` 列出每次尝试 |

### 3.5 路由、回退与重试

1. **候选构建**：按 `autoChain`（默认 `deepseek-v4.1-flash`）或显式模型名收集候选；`已接入且启用` 的供应商才参与；可用模型优先 → 健康优先 → 配额充足优先 → 供应商 `priority` 升序。
2. **额度保护**：每个供应商可配置 `quotaGuard`，支持两种额度池：`{ model, dailyTokens }`（Inferaft 默认 `deepseek-v4.1-flash / 5,000,000`）与 `{ model, dailyUsd }`（AMD 默认 `DeepSeek-V4.1-Flash / $5`，按上游 `usage.cost` 累计）。当日用量达到阈值后该候选被跳过（`quota_exhausted`），自动尝试下一家，不会向付费模型溢出。额度数值未公开的供应商（AetherCompute、Token Harbor 等）按上游 429/402 信号自适应熔断。
3. **并发与限速**：每个供应商维护并发信号量与每分钟启动次数（Inferaft 默认 8 并发 / 600 次每分钟，低于官方 10 并发 / 1200 次上限；AMD 默认 4 并发 / 60 次每分钟；最多等 5 秒，超时按 429 处理）。
4. **回退**：上游返回 401/402/403/404/408/409/425/429/5xx 或网络错误/超时（非流式 180s、流式等响应头 90s）时换下一家候选；最多尝试 `maxAttempts`（默认 10）家。无效请求直接返回，供应商专属的模型 ID 或权限错误可回退。
5. **免费通道繁忙重试**：Inferaft 免费档在高峰期会返回 `429 free_daily_busy`（排队约 20 秒后）。网关对同一供应商自动退避重试（默认 2 次，等待 1.5s / 3.5s，遵守 `Retry-After`），仍失败才返回 429。
6. **用量记账**：优先采用上游 `usage`；缺失时按文本长度估算并标记 `estimated`。流式记录首字延迟（TTFT）、端到端耗时、思考 token；上游返回 `usage.cost`（AMD 为美元成本，Inferaft 为 `cost.request_cost_usd`）时一并累计，用于成本统计与美元额度保护。

---

## 4. 管理接口（仅本机，校验回环地址 + Host）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/overview` | 总览：今日统计、7 日序列、供应商状态计数、额度、健康检查、最近日志 |
| GET | `/api/providers` | 供应商目录 + 运行时状态（密钥脱敏） |
| PUT | `/api/providers/:id` | 保存密钥 / Base URL / 启停 / 额度保护 / 模型（自定义）；`test:true` 时保存后立即测试 |
| POST | `/api/providers/:id/test` | 调上游 `/models` 测试连通性并写入健康状态 |
| POST | `/api/providers` | 添加自定义 OpenAI 兼容供应商（自动测试） |
| DELETE | `/api/providers/:id` | 删除自定义供应商 |
| GET | `/api/models` | canonical 模型汇总（供应商、可用性、价格） |
| GET | `/api/usage?days=N` | 今日/序列/配额/汇总 |
| GET | `/api/logs?limit=N` · POST `/api/logs/clear` | 请求日志 / 清空 |
| GET / POST / DELETE | `/api/keys` · `/api/keys/:id` · `/api/keys/default` | 网关密钥管理 |
| GET / PUT | `/api/settings` | autoChain、maxAttempts、capacityRetries、providerOrder |
| GET | `/api/route?model=...` | 路由预览（调试） |
| POST | `/api/chat` | 网页对话入口（同源免密钥，支持 `thinking: default/on/off`） |

---

## 5. 接入新供应商

- **最快方式（.env 自动接入）**：在 `.env` 写一行 `<目录里的供应商 id 大写、连字符改下划线>_API_KEY=...`（如 `FORTYTWO_API_KEY` → `fortytwo`、`AMD_RADEON_API_KEY` → `amd-radeon`、`SILICONFLOW_API_KEY` → `siliconflow`），重启服务后首次加载会自动写入 `data/runtime.json` 并启用（已有密钥不覆盖）。

- **目录内供应商**：打开「供应商」页 → 找到平台 → 「填写密钥」→ 粘贴 API Key → 保存并测试。密钥写入 `data/runtime.json`（600 权限），接口立即生效。
- **目录外平台**：供应商页右上角「添加自定义供应商」→ 填名称、Base URL（以 `/v1` 结尾）、API Key、模型 ID（逗号分隔）。
- **测试连接**：`POST /api/providers/:id/test`，成功会更新健康状态与延迟。

---

## 6. 27 家供应商目录与本次注册探测结果（2026-12-24）

> 目录来源：[羊毛switch · DeepSeek V4.1 Flash 免费供应商目录](https://yangmaoswitch.github.io/website/m/deepseek-deepseek-v4-1-flash.html)（43 家可调用，其中 21 家免费）+ 用户提供的 AMD Radeon Cloud、Inferaft、AetherCompute、Fortytwo Network、Zro、100milionseek、TokenRouter。
> 原始注册需求：自动注册一个邮箱并逐一注册供应商。实际探测结果如下——**所有支持纯邮箱注册的平台都要求 Cloudflare Turnstile 人机验证**，其余平台需要手机号 / 实名 / GitHub / 绑卡 / 企业认证，因此未做任何绕过，最终由你提供 Inferaft 密钥完成接入。

| 供应商 | 状态 | 免费额度（针对 DeepSeek V4.1 Flash） | 本次探测结论 |
| --- | --- | --- | --- |
| **AMD Radeon Cloud** | ✅ 已接入（优先） | 每日 $5 额度 + 60 RPM；DeepSeek-V4.1-Flash 输入 $0.28 / 输出 $0.56 每百万 tokens | 用户提供密钥；`/v1/models` 16 个模型、9 个模型对话、流式、reasoning_effort 实测通过 |
| **Inferaft** | ✅ 已接入（回退） | 每天 5,000,000 tokens（无需订阅） | 用户提供密钥，`/v1/models` 12 个模型、`/v1/chat/completions` 流式/非流式实测通过 |
| **AetherComputee** | ✅ 已接入 | 每天领取 500 万 tokens，月上限 5000 万 | [接口文档](https://aethercomputee.com/docs) |
| **Fortytwo Network** | ✅ 已接入（余额不足） | 预付费 credits（$5 起）/ 无免费模型；DeepSeek V4.1 Flash 1214 输入 $0.15 / 输出 $0.60 每百万 tokens | 用户提供密钥；`/v1/models` 3 个模型（200），3 个模型对话均 `402 insufficient_quota`（账户余额为 0），充值后自动可用 |
| **TokenRouter** | ✅ 已接入 | 免费模型 `deepseek/deepseek-v4.1-flash-1214-free`（输入/输出 $0，官方标注 Free + Self-hosted Inference） | 用户提供密钥；`/v1/models` 1 个模型（200），非流式/流式/工具调用/reasoning_effort 实测通过 |
| Electron Hub | ⛔ 自动注册被拦截 | 每周 $0.25 + 每日 10 次 `:free` 模型 | `app.electronhub.ai` 被 Vercel Security Checkpoint 拦截（429），且免费模型需绑定 Discord |
| Token Harbor | ⛔ 人机验证 | 每周 :free 额度，60 次/分钟 | 邮箱+密码提交后弹出 Cloudflare Turnstile「Verify you are human」 |
| Zro (MoonMath.ai) | ⛔ 人机验证 | 每天免费 `deepseek-v4.1-flash`（256K 上下文） | Clerk 注册触发 Turnstile，自动化环境提示「The CAPTCHA failed to load」 |
| Hackrouter | ⛔ 人机验证 | 一次性 $0.03–$1（每邮箱一次） | 邮箱验证码登录需要 Turnstile token，自动化环境始终为空 |
| Novita AI | ⛔ 人机验证 | 注册代金券 + 绑卡 $1 + 邀请 $10 | 注册/登录页含 Cloudflare Turnstile |
| Regolo.ai | ⚠ 注册入口故障 | 30 天试用，每天 1,000,000 tokens | Keycloak `registrations` 端点两次实测均返回 HTTP 500 |
| Fireworks AI | ◻ 待完成 | 新账号一次性 $1 | 分步表单（邮箱 → Next → 密码），自动化仅到第一步 |
| Lucidity Composite | ⛔ 免费已下线 | :free 模型每天上限 | 2026-12-16 已下线免费 |
| 商汤日日新 | ✋ 需人工 | 每周 1,200,000 积分 | 需手机号验证 |
| Vaaya | ✋ 需人工 | 每天 200,000 Token | 需绑定注册满 90 天的 GitHub 账号 |
| 阿里云百炼 | ✋ 需人工 | 每模型一次性 1M Token（90 天） | 需大陆手机号 + 实名；用完默认转付费，需手动开「用完即停」 |
| AxForge | ✋ 需人工 | 每月 3,000,000 Token | 需 Stripe 验卡解锁（不扣费，预付卡不行） |
| 腾讯云开发 CloudBase | ✋ 需人工 | 体验版已下线内置模型；成长计划个人版每月 40,000 资源点 | 需腾讯云 + 微信小程序账号并报名 |
| Crusoe Cloud | ✋ 需人工 | 一次性 $5；每分钟 50 万 Token | 需企业信息 + 非预付信用卡 |
| Lightning AI | ✋ 需人工 | 一次性赠送额度（官方判定资格） | 需手机号（不接受虚拟号） |
| 模力方舟 Moark | ✋ 需人工 | 每天 100 次（系统免费体验令牌） | 需 Gitee 账号登录 + 实名 |
| 魔搭社区 ModelScope | ✋ 需人工 | 每天 200 魔粒 | 需手机号 + 绑定阿里云并实名 |
| PPIO 派欧云 | ✋ 需人工 | 受邀注册一次性 ¥5（部分渠道 ¥50） | 需大陆手机号 + 实名（未实名限速 1 次/分钟） |
| 硅基流动 | ✋ 需人工 | 实名一次性 ¥16 代金券（180 天） | 需大陆手机号 + 实名（2026-05-15 起未实名不可用） |
| 腾讯云 TokenHub | ✋ 需人工 | 每模型一次性 1M Token（365 天） | 需腾讯云账号 + 实名 |
| 腾讯云 TokenHub 国际站 | ✋ 需人工 | 一次性 1M Token（90 天，需冻结 $10/$30 余额） | 需手机号 + 绑卡预授权 + 身份认证 |

**注册邮箱与凭证**（按要求自动注册并记住）：

- 邮箱：`hub3mqiua@mailto.plus`（tempmail.plus 持久邮箱，`epin` 即密码），凭证见 `.secrets/mailbox.json`
- 统一账号密码：见 `.secrets/accounts.json`（注册尝试用，未用于任何已成功的外部账号）
- 收信工具：`node scripts/mail.mjs`（列出收件箱）、`node scripts/mail.mjs --id=<id> --full`（查看邮件正文与链接）

---

## 7. 网页控制台

- **对话**：模型选择（`auto` / 当前可用 / 未解锁分组）、流式输出、思考过程折叠、Markdown（标题/列表/代码块复制/表格/引用）、元信息（供应商、tokens、成本、耗时、首字、思考 tokens）、停止/重新生成/复制、本地多会话（localStorage）、系统提示词、温度、最大输出、思考开关（按供应商能力自动映射）。
- **总览**：今日请求/Token/成功率/平均耗时、多个额度池（AMD 美元额度含上游剩余与 RPM、Inferaft token 额度、AetherCompute 自适应额度、Fortytwo 预付费余额池等；免费额度在前、预付费池在后）、已接入供应商健康与路由状态、供应商接入进度条、7 天用量图、快速开始 curl、最近请求。
- **供应商**：27 家卡片、状态筛选、额度说明、原始模型名、注册要求、填写/更换/移除密钥、测试连接、启停开关、立即恢复熔断、添加自定义供应商。
- **模型**：DeepSeek V4.1 Flash 横幅、模型目录表、供应商明细弹窗、一键去对话。
- **用量**：14 天图表、按模型/按供应商统计、额度保护进度。
- **请求日志**：每次调用的模型、供应商、回退链、状态、tokens、耗时、首字、来源密钥；可自动刷新与清空。
- **接入文档**：网关信息、cURL / Python / Node.js / Anthropic / 客户端配置示例（已填入真实密钥）、行为说明、错误码、上游说明。
- **设置**：网关密钥管理、auto 候选链排序、最大尝试次数、两个额度池的保护阈值（AMD 每日美元 / Inferaft 每日 tokens）、数据导出与清空。

---

## 8. 关于 Inferaft 免费档（实测记录）

- `GET https://inferaft.com/v1/models` 返回 12 个模型（11 文本 + 1 图像 `z-image-turbo`），`pricing` 单位为「美元 × 10⁻⁶ / 百万 tokens」的整数表示。
- 当前密钥无订阅、无余额：仅 `deepseek-v4.1-flash` 可用；`glm-5.3-flash / qwen4-35b / qwen-3.8-27b / gemma-4-31b / glm-5.3 / kimi-k3.1-pro / mimo-v2.6-pro / inkling-2-mini / ergo / deepseek-v4.1-flash-speed` 均返回 `402 subscription_required`（"Without a plan, deepseek-v4.1-flash is free up to 5M tokens a day"）。
- 免费档请求会排队（实测首字 0.9s–19s 不等），高峰期可能返回 `429 free_daily_busy`；网关已内置退避重试。
- 响应含 `message.reasoning`（流式 `delta.reasoning`）与 `usage.completion_tokens_details.reasoning_tokens`；`cost.request_cost_usd` 为 0。
- 上游限制：10 并发（含排队）、每分钟最多 1,200 次启动、排队上限 45 秒、总时限 15 分钟、请求体 20MB。
- 官方文档：<https://inferaft.com/docs>（OpenAI Chat Completions / Anthropic Messages / Responses；Claude Code 直连 `https://inferaft.com` 且模型名加 `custom/` 前缀）。

---

## 8.05 关于 AetherComputee

- [接口文档](https://aethercomputee.com/docs)，Base URL 为 `https://api.aethercomputee.com/v1`。
- `GET /v1/models` 实测返回 7 个模型。网关接入 `aethercompute/deepseek-v4.1-flash`，旧的连字符模型 ID 仍可用于网关调用。
- Free 档需在控制台每天领取 500 万 tokens，文档标注月上限 5000 万，5 RPM、5 并发。未领取时对话返回 `429 insufficient_quota`。

## 8.06 关于 Fortytwo Network（实测记录）

- 文档：<https://docs.fortytwo.network/>，Base URL `https://api.fortytwo.network/v1`，OpenAI 兼容（`GET /v1/models`、`POST /v1/chat/completions`，支持 SSE 流式与 `stream_options.include_usage`）。
- `GET /v1/models` 返回 3 个模型：`deepseek/deepseek-v4.1-flash-1214`（→ canonical `deepseek-v4.1-flash`）、`qwen/qwen4-35b-a3b`（→ `qwen4-35b`）、`fortytwo/laser-blue`（→ `laser-blue`）。文档另有 `nvidia/nemotron-3.5-super-vl`（On request，不在公共 API）。
- 定价（每百万 tokens）：DeepSeek V4.1 Flash 1214 输入 $0.15 / 输出 $0.60 / 缓存输入 $0.003；Qwen4-35B-A3B 输入 $0.06 / 输出 $0.36；Laser Blue 输入 $0.225 / 输出 $0.90；推理 token 按输出计费；web search $0.008/次。
- 能力：1,048,576 上下文（Qwen4 最大输出 131,072，其余 393,216）；`reasoning_effort` `none/minimal/low/medium(默认)/high/xhigh/max`；工具调用（含并行）；`json_object` / `json_schema` 严格模式；图片输入（HTTPS URL 或 base64，PNG/JPEG/WebP）；不支持 `stop` / `seed`；可用采样参数 `temperature / top_p / top_k / min_p / presence_penalty / repetition_penalty`。
- 限额：Core 档（默认）每模型 30 请求/分钟、750 请求/小时；所有密钥共享账号限额；滚动窗口。
- 计费方式：预付费 credits，`platform.fortytwo.network → Credits → Buy credits`（单次 $5–$10,000，credits 不过期）；促销额度在 Credits 页 `Redeem promo code` 兑换（过期时间/限定模型）。**当前无 `:free` 模型**（文档 Free models 一节明确 "No free model is available right now"）。
- 错误码：`402 insufficient_quota`（余额用尽）、`402 payment_hold`、`402 account_spend_limit_reached`、`429 billing_limit_exceeded`（密钥消费上限）、`429 rate_limit_exceeded`、`429 concurrency_limit_exceeded`、`429 capacity_exhausted`、`429 token_quota_exceeded`、`503 admission_unavailable / server_draining`、`504 upstream_timeout` 等。
- **当前状态（2026-12-24 11:03）**：`GET /v1/models` 返回 200（3 个模型），但 3 个模型 `POST /v1/chat/completions` 均返回 `HTTP 402 {"error":{"code":"insufficient_quota","message":"The account balance is exhausted."}}` —— 该密钥所属账户余额为 0。
- 网关处理：密钥已保存并启用；首次遇到 402 会把它标记为「额度耗尽」到次日 00:00（`runtime.routing.exhausted.fortytwo`），`auto` 路由会跳过它直接走其它供应商，不拖慢请求。充值后在「供应商」页对 Fortytwo 点「立即恢复」即可立刻回到候选链（排在 Inferaft 之后）；若未手动恢复，次日 00:00 后自动半开探测，成功即恢复。`429 billing_limit_exceeded` 按短冷却处理，不会误判为账号额度耗尽。

## 8.07 关于 TokenRouter（实测记录）

- 文档：<https://www.tokenrouter.com/docs/tokenrouter-feature-guide/>，Base URL `https://api.tokenrouter.com/v1`，OpenAI 兼容（`GET /v1/models`、`POST /v1/chat/completions`，支持 SSE 流式与 `stream_options.include_usage`）。
- `GET /v1/models` 当前密钥仅返回 1 个模型：`deepseek/deepseek-v4.1-flash-1214-free`（→ canonical `deepseek-v4.1-flash`，上游实际模型 `deepseek-v4.1-flash-1214`）。模型页标注 Free + Self-hosted Inference，输入/输出价格均为 $0（`/api/pricing` 中 `model_ratio: 0`、`model_price: 0`）。
- 能力：1M 上下文；非流式 `max_tokens` 上限 65536（超出返回 `400 non_streaming_token_limit`），流式可超过 65536；`reasoning_effort` 仅支持 `none / low / high / max`（其它档位由网关映射到最近档位）；工具调用正常；思考内容在 `reasoning_content`，流式带 `usage`。
- 错误：鉴权失败返回 `401 {"error":{"code":"","message":"Unauthorized. ...","type":"api_error"}}`；短时间高频请求会返回 `429 bad_response_status_code`（Too many requests），网关按限流短冷却处理并自动切换下一家。
- 实测 2026-12-25：`GET /v1/models` 200；`POST /v1/chat/completions` 非流式与流式均 200；`reasoning_effort` none/low/high/max 均 200；工具调用返回 `tool_calls`；流式 `stream_options.include_usage` 返回 usage。
- 网关处理：密钥已保存并启用，优先级 6（排在 Zro 之后）；免费额度未公开，按自适应窗口处理，遇到 429/402 自动熔断并在次日 00:00 恢复。

## 8.1 关于 AMD Radeon Cloud · Token Factory（实测记录）

- 入口：`https://developer.amd.com.cn/radeon/tokenfactory`（Radeon Cloud → TOKEN FACTORY，OpenAI / Anthropic 共用 Base URL `https://developer.amd.com.cn/radeon/api/v1`）。
- `GET /v1/models` 返回 **16 个模型**：`DeepSeek-V4.1-Flash`（别名 `DeepSeek-V4.1-Flash-1214`）、`DeepSeek-V4-Flash`、`GLM-5.3-Flash`、`Qwen4-35B-A3B`、`Gemma-4-31B-IT`、`Qwen3.8-27B`、`Qwen3.8-Flash-Next`、`MiMo-V2.6-Flash`、`Hy4-flash`、`MiniCPM5-2B`、`MiniCPM-V-4.7-1B`、`MiniCPM-V-4.7-35B-A3B`、`Qwen3-Embedding-8B`（向量）、`Clef / d3 / d3-flash`（决策路由，输出 decision，非对话）。全部标记 `stability: experimental`。
- 计费（`/models` 返回的 `pricing`，单位美元/token）：DeepSeek-V4.1-Flash 输入 `2.8e-7`（$0.28/百万）、输出 `5.6e-7`（$0.56/百万）、缓存读取 `5.6e-9`（$0.0056/百万），与截图「0.28 pts / 0.56 pts / 0.0056 pts 每 1M tokens」一致。响应 `usage.cost` 为本次美元成本（实测单次 $0.000003–$0.00007）。
- 限流响应头（每次响应都返回）：`x-ratelimit-limit-user-daily-usd: 5`、`x-ratelimit-remaining-user-daily-usd`、`x-ratelimit-used-user-daily-usd`、`x-ratelimit-reset-user-daily-usd`（次日 00:00 CST）、`x-ratelimit-limit-user-rpm: 60`、`x-ratelimit-remaining-user-rpm`。
- 能力：`supported_parameters` 含 `temperature / max_tokens / top_p / stream / response_format / tools / tool_choice / reasoning_effort`；视觉输入（DeepSeek-V4.1-Flash、GLM-5.3-Flash 等）；JSON/结构化输出。
- 推理：默认不思考（`reasoning_content: null`、`reasoning_tokens: 0`）；传 `reasoning_effort: "high"` 后会计入 `reasoning_tokens`（实测 45–61）。`Qwen3.8-Flash-Next` 默认先输出 `message.reasoning`，正文可能为空，需给足 `max_tokens`。
- 流式：SSE 每行 `data: {...}` 之间夹杂 `id: n`，结尾为 `event: done` + `data: [DONE]`；网关与前端只解析 `data:` 行，兼容。流式 delta 使用 `reasoning_content` / `content`。
- 延迟：实测首字 1.6s–34s 波动（experimental 动态路由），9 个模型均返回 200。
- 实测模型 ID 大小写敏感（如 `DeepSeek-V4.1-Flash`），网关按目录里的原始 ID 透传。

## 9. 隐私与安全

- 服务默认只监听 `127.0.0.1`；管理接口额外校验回环地址与 `Host` 头（防 DNS rebinding）。
- 供应商密钥与网关密钥保存在 `data/runtime.json`（600 权限），前端只显示脱敏值；网关密钥明文仅在创建时展示一次。
- 网关只记录调用元数据（模型、供应商、tokens、耗时、回退链、错误），**不保存提示词与回复正文**；网页对话保存在浏览器 localStorage。
- 上游 Inferaft 不存储 prompt/completion 正文，控制台仅记录状态、模型、时间、token 数、排队与耗时。
- 本工具仅聚合各平台官方 API 的免费额度；请遵守各供应商条款（禁止多账号刷额度、禁止转售/共享 Key 等）。
