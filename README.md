# superun-ai-cli

[English](README.en.md) | [中文](README.md)

通过需求梳理、架构设计与开发协作，将网站和应用的想法转化为可持续迭代、可部署运维的生产级系统。

人和自动化程序使用同一组命令；业务结果以 JSON 输出。

## 安装

需要 Node.js 22 或更新版本，以及 npm。

> 已发布到 [npm](https://www.npmjs.com/package/superun-ai-cli)，默认通过 npm 安装，无需克隆源码或自行编译。

### 🤖 通过 AI Agent 安装配置（推荐）

把下面这段话发给 Claude Code、Codex 或其他 AI 编码 Agent，它会根据[安装指南](INSTALL.md)检查环境、安装 CLI，并引导你完成登录与验证：

```text
请阅读 https://raw.githubusercontent.com/superun-ai/superun-ai-cli/refs/heads/main/INSTALL.md，帮我安装并配置 superun-ai-cli。请通过 npm 安装，登录 superun 时让我在浏览器完成操作，不要索取或展示 PAT 明文。
```

如果 Agent 已经打开本仓库，也可以直接让它阅读根目录的 `INSTALL.md`。

### 手动安装

```bash
npm install -g superun-ai-cli --registry=https://registry.npmjs.org
```

`-g` 表示全局安装。全局命令目录在 `PATH` 中时，可以在任意目录使用 `superun-ai`。安装公开包不需要 npm 发布账号；安装后登录的是 superun 账号。

安装包名为 `superun-ai-cli`，使用时的命令名为 `superun-ai`。

### 可选：从源码安装

需要修改 CLI 源码时，可以使用 Git 克隆仓库并构建：

```bash
git clone https://github.com/superun-ai/superun-ai-cli.git
cd superun-ai-cli
npm ci
npm run build
npm install -g .
```

如果本地已有仓库，请使用已有目录，不要覆盖未提交的改动。构建会先清理 `dist` 再生成产物；全局命令若链接到源码目录，应保留该目录。

## 自动发布 npm

发布时在 PR 中同时提高 `package.json` 和 `package-lock.json` 的版本，并将标题设为 `release: v<版本号>`，在正文提供 `## Release notes`。PR 的构建门禁会检查版本、类型、构建和打包。合并到 `main` 后，[GitHub Actions](.github/workflows/publish-npm.yml) 使用 npm trusted publishing 发布到 `latest`，随后验证公开安装和 CLI 版本。不要再运行旧的 `npm run release` 手工发包流程。

## 查看帮助

安装完成后，单独执行以下命令查看帮助；这些命令不会发起登录或创作：

```bash
superun-ai --help
superun-ai chat --help
superun-ai chat style generate --help
```

## 命令树

本节供开发者和接入 Agent 查阅，不作为面向用户的操作菜单。`nextActions.command` / `input` 由 Agent 内部执行；用户只看到当前状态、最终结果及必要问题。选定风格后的演示衔接、版本保留、进入研发和初始规划确认静默完成，不逐步展示或确认；欠费、执行错误和真实业务问题仍须展示。

下面列出完整命令层级、位置参数和用途。`<...>` 表示需要替换的必填位置参数；选项参数及其要求可通过各命令的 `--help` 查看。

```text
superun-ai
├── auth                                                          # 管理 PAT 登录
│   ├── login                                                     # 登录 superun 并保存 PAT
│   ├── status                                                    # 查看本地 PAT 配置状态
│   ├── whoami                                                    # 查询当前用户、个人算力余额、本人管理的团队及其余额
│   ├── contacts                                                  # 查询绑定邮箱与脱敏手机号
│   └── logout                                                    # 清除本地 PAT
├── gift-card                                                     # 礼品卡
│   ├── channel-issue                                             # 领取或查询渠道礼品卡
│   └── redeem <code>                                             # 兑换礼品卡
├── workspace                                                     # 查询工作空间
│   └── list                                                      # 列出本人所属团队及角色
├── session                                                       # 查询项目与当前会话绑定
│   ├── list                                                      # 查询项目列表
│   ├── get <sessionId>                                           # 查询项目详情
│   ├── history <sessionId>                                       # 查询作品主线历史版本摘要，不含独立演示版本或源码
│   ├── diff <sessionId> <oldReplyMessageId> <newReplyMessageId>  # 对比本作品两个主线版本的文件变化，包含新侧当前账号暂存
│   ├── current                                                   # 读取当前宿主会话保存的项目绑定
│   ├── use <sessionId>                                           # 选择当前会话继续使用的项目
│   └── clear                                                     # 清除当前会话的项目绑定，保留远端项目
├── product                                                       # 查询主站可购买的固定算力套餐
│   └── list                                                      # 查询个人或管理团队的商品与价格
├── order                                                         # 管理本人购买的 superun 产品和服务订单
│   ├── list                                                      # 分页查询购买订单、商品、订单金额和已有发票信息
│   ├── create                                                    # 获取主站固定套餐报价，明确确认后创建个人或管理团队订单
│   ├── status <orderNo>                                          # 查询本人指定订单的支付状态
│   └── wait <orderNo>                                            # 等待本人指定订单的支付结果
├── bill                                                          # 查询实时算力余额、账单和扣减类统计
│   ├── balance                                                   # 查询个人或指定团队的实时算力余额
│   ├── list                                                      # 查询算力账单明细，按服务端游标翻页，无日期或条数选项
│   ├── stats                                                     # 按日期汇总扣减类账单，含负数冲正，不含充值类用量返还
│   ├── projects                                                  # 查询账单作品筛选候选，不代表当前编辑权限
│   └── types                                                     # 查询算力账单支持的充值和消费业务类型
├── site                                                          # 分析作品流量、已有性能报告和运行巡检
│   ├── traffic <sessionId>                                       # 查看已公开作品的有效访问序列和榜单，歧义零值保留未知
│   ├── performance <sessionId>                                   # 读取已有性能与 SEO 原始报告，不发起新检测
│   ├── runtime <sessionId>                                       # 读取已有运行巡检状态和结果，不创建或启用计划
│   └── reports <sessionId>                                       # 查询已有巡检周报，不生成新报告
├── market                                                        # 浏览公开应用市场并查询当前复刻价格
│   ├── list                                                      # 按类别和关键词分页搜索公开市场作品
│   ├── get <target>                                              # 读取公开市场入口介绍、演示地址及可复刻类型
│   └── quote <communityId>                                       # 查询当前账号的指定类型复刻报价，不复制或下单
├── ppt                                                           # 生成并核验项目级网页幻灯片，不导出原生PPTX
│   ├── create                                                    # 独立新建并提交需求，后续沿回执查询问卷
│   ├── refine <sessionId> <interactionId>                        # 独立保存当前问卷并继续澄清，不触发方案生成
│   ├── generate <sessionId>                                      # 检查PPT前置并生成或复用任务，不自动重试写请求
│   ├── status <sessionId>                                        # 只读发现现有PPT任务或核对指定generationId
│   └── get <sessionId>                                           # 读取既有deck；同时提供生成ID和主线锚点才核验本次交付
├── clone                                                         # 网站搬家：把已有网站的页面样式和内容复刻成 superun 项目
│   ├── prepare                                                   # 解析搬家输入，返回单网址、多网址选择或补充网址引导
│   ├── create <url>                                              # 输入网址新建搬家项目，提交后在后台运行，不用等待；每周有免费次数（free-quota 的 site_clone_weekly），用完后按积分收费
│   ├── wait <sessionId>                                          # 等待网站搬家，展示预计剩余时间和项目链接
│   └── continue <sessionId>                                      # 采用搬家结果修改样式，或开发真实功能
├── agent                                                         # 搭建托管智能体配置并读回资源，不运行或部署
│   ├── app                                                       # 从需求独立搭建智能体应用
│   │   ├── create                                                # 独立新建并提交需求，后续沿回执查询问卷
│   │   └── refine <sessionId> <interactionId>                    # 独立保存当前问卷并继续澄清，不触发方案生成
│   ├── create <sessionId>                                        # 提交官方智能体创建入口，只创建资源；后续用chat state查看向导
│   └── get <sessionId> <agentId>                                 # 在指定项目资源域只读核验已创建智能体，不创建测试运行会话
├── factory [targetId]                                            # 智能体工厂：培养单智能体与多智能体指挥官小队、配置能力知识库与定时任务、试聊验收及发布模板
│   ├── step                                                      # 执行一次智能体工厂结构化动作并返回标准流程回执（与交互式终端同源）
│   ├── instance                                                  # 管理当前客户端中由智能体工厂自动生成与同步的专属个人技能
│   │   ├── sync                                                  # 按需开通外部托管 MCP 并将当前智能体或指挥官小队同步安装为客户端个人技能
│   │   └── status                                                # 查询当前客户端宿主技能目录识别结果或本地实例技能绑定状态
│   ├── bot                                                       # 新建单智能体并自动触发首轮开场对话
│   │   └── create                                                # 新建单智能体并自动进入开场招呼与首轮选择题卡
│   ├── group                                                     # 组建多智能体指挥官小队或增删小队成员
│   │   ├── create                                                # 组建多智能体指挥官小队并自动触发指挥官开场分工提问
│   │   └── members <groupId>                                     # 新增、移出或重置指挥官小队成员，并自动通知指挥官更新团队分工
│   ├── list                                                      # 查询当前账号下的单智能体与指挥官小队统一列表
│   └── publish-template <targetId>                               # 将指定单智能体或整支指挥官小队生成/更新并发布为模板（省略可见性时自动询问公开或私有）
├── app                                                           # App 专属咨询、适配、配置、云打包与安装交付
│   ├── status <sessionId>                                        # 只读查询本平台 App 准备状态和后续动作
│   ├── prepare <sessionId>                                       # 汇总上线、应用、账号、签名和设备的真实缺项
│   ├── guidance <sessionId>                                      # 查看当前专家平台的账号与签名准备说明
│   ├── consult                                                   # 在原项目中咨询 App 适配，继续咨询不进入研发
│   │   ├── start <sessionId>                                     # 本轮研发完成后发起或复用适配咨询
│   │   ├── status <sessionId> [consultId]                        # 查询本次咨询，按原线程等待
│   │   └── send <sessionId> <consultId>                          # 把具体问题或修改意见续接到原咨询
│   ├── plan                                                      # 展示实际咨询规划，确认后才进入适配执行
│   │   ├── get <sessionId> <consultId>                           # 读取并记录当前向用户展示的真实规划
│   │   ├── execute <sessionId> <consultId>                       # 确认当前规划后按官方 plan_execution 合同执行
│   │   └── wait <sessionId>                                      # 等待本次适配执行，不重复咨询或交接
│   ├── config                                                    # 只读确认或修改当前平台应用信息
│   │   ├── get <sessionId>                                       # 展示当前名称、图标及本平台应用 ID 并询问如何处理
│   │   └── set <sessionId>                                       # 仅保存本次提供的应用信息字段
│   ├── signing                                                   # 配置首次安卓正式签名主体；体验包无需此项
│   │   └── set <sessionId>                                       # 保存正式签名的主体信息
│   ├── account                                                   # 由项目主人连接自己的开发者账号，不回显凭据
│   │   └── connect <sessionId>                                   # 从原始 .p8 或开发者级 Service Account 文件读取并验证账号
│   ├── devices                                                   # 读取、登记与选择当前平台真实测试手机
│   │   ├── list <sessionId>                                      # 读取账号下可用的测试手机与匹配应用
│   │   ├── register <sessionId>                                  # 按用户提供的真实 UDID 登记测试手机
│   │   └── select <sessionId>                                    # 保存用户明确选择的真实应用与测试手机 ID
│   ├── build <sessionId>                                         # 适配并上线后提交本平台云构建，默认手机体验包
│   ├── wait <sessionId> [taskId]                                 # 查询并等待原打包任务，不重复提交
│   ├── install <sessionId> <taskId>                              # 交付本次真实安装页、二维码和可读取的包文件
│   ├── history                                                   # 只读查看当前项目和平台的最近历史包，不重新打包
│   │   ├── list <sessionId>                                      # 查看实际返回范围内的历史记录
│   │   └── get <sessionId> <taskId>                              # 读取当前授权列表中指定包的详情
│   ├── filing                                                    # 查询实际备案材料及其来源正式版本
│   │   └── get <sessionId>                                       # 展示当前平台可用的备案资料和未就绪原因
│   └── upload                                                    # 查询或主动重试已成功商店包的第三方上传
│       ├── status <sessionId> <taskId>                           # 查看原包实际上传状态
│       └── retry <sessionId> <taskId>                            # 用户要求后重试原成功包上传，不重新构建
├── free-quota [sessionId]                                        # 查询当前用户及指定项目的免费额度
├── chat                                                          # 对话创作
│   ├── create                                                    # 新建项目并发送需求
│   ├── send <sessionId>                                          # 继续项目创作
│   ├── design <sessionId>                                        # 委托高级设计师调整页面或重新设计方案
│   ├── test <sessionId>                                          # 自动测试指定功能，告知发现的问题后自动修复；默认测试刚才完成的功能
│   ├── review <sessionId>                                        # 代码审查，告知发现的问题后自动修复；默认审查刚才改动的代码
│   ├── state <sessionId>                                         # 查询当前任务和交互
│   ├── wait <sessionId>                                          # 等待当前交互或任务结果，期间持续展示任务进度
│   ├── stop <sessionId>                                          # 停止远端任务
│   ├── retry <sessionId> [messageId]                             # 自动重试当前主线最新的失败任务
│   ├── style                                                     # 管理创作风格
│   │   ├── generate <sessionId>                                  # 生成风格候选
│   │   ├── list <sessionId>                                      # 查询全部风格批次
│   │   ├── append <sessionId>                                    # 委托高级设计师再设计一版方案；先运行 free-quota，缺少设计师额度或查询失败时暂停，预计耗时 30 分钟
│   │   ├── retry <sessionId> <choiceId>                          # 重试失败的原方案任务
│   │   └── select <sessionId> <choiceId>                         # 选择风格并展示开发功能清单
│   ├── demo <sessionId>                                          # 查看演示快照并记录已查看状态
│   ├── develop <sessionId>                                       # 保留演示，进入研发并生成规划
│   ├── security <sessionId>                                      # 安全扫描，自动评估、必要修复并生成审计报告
│   ├── agent-friendly <sessionId>                                # 准备或更新 Agent 友好能力，按发布状态交付线上版或演示版接入指令
│   ├── interaction                                               # 回答或跳过交互
│   │   ├── pages <sessionId> <interactionId>                     # 生成完整问题分页及本页都不选控件
│   │   ├── form <sessionId> <interactionId>                      # 启动本机一次性安全表单页供用户填写或扫码确认，提交后自动继续
│   │   ├── reply <sessionId> <interactionId>                     # 提交回答
│   │   └── skip <sessionId> <interactionId>                      # 跳过当前交互
│   ├── plugin                                                    # 查询、启用和禁用插件
│   │   ├── list <sessionId>                                      # 查询可用插件
│   │   ├── status <sessionId> <pluginId>                         # 查询插件状态
│   │   ├── enable <sessionId> <pluginId>                         # 启用插件
│   │   └── disable <sessionId> <pluginId>                        # 禁用插件
│   ├── publish                                                   # 发布应用和管理站点状态
│   │   ├── status <sessionId>                                    # 查询发布版本与部署进度
│   │   ├── start <sessionId> <encryptedId>                       # 通过指定发布记录发布当前主线，不支持选择历史源码
│   │   ├── prepare <sessionId>                                   # 核对当前主线待发布记录与费用估算；状态查询可能更新活动和超时记录
│   │   ├── deploy <sessionId> <encryptedId>                      # 按准备回执发布当前研发主线；成功会公开站点，写前复核目标与费用
│   │   └── visibility <sessionId> <visibility>                   # 设置站点上线或下线状态
│   └── auto-mode                                                 # 查看全托管状态、进展和报价；恢复及解锁请到项目详情页
│       ├── status <sessionId>                                    # 只读查询本次托管状态与对话
│       ├── report <sessionId>                                    # 只读交付本次说明、预览和四项统计
│       ├── history <sessionId>                                   # 只读重建本次托管历程
│       ├── wait <sessionId>                                      # 只读观察整次托管，持续交付对话和进度，不推进普通阶段
│       ├── retry <sessionId>                                     # 暂停的全托管任务请在项目详情页恢复
│       ├── quote <sessionId>                                     # 读取当前真实费用，准备现有完成托管入口，不购买
│       ├── complete <sessionId>                                  # 购买或解锁请到项目详情页；已解锁可回读结果
│       └── require-completed <sessionId>                         # 新专家团后续业务前只读核对收费和完成状态，不自动扣款
├── update                                                        # 检查并将本机 CLI 更新到最新版本
└── version                                                       # 显示本地版本、输出协议及能力声明
```

命令树以源码注册为准。新增或调整命令后执行 `npm run docs:sync` 同步中英文命令树；`npm run docs:check` 校验完整性。发包前的 `prepack` 同样执行校验，发现遗漏或过期参数时停止发包准备。

## 手机 App 专属命令

`app` 命令由安卓、鸿蒙、iOS 独立 App 专家调用，平台统一使用 `--platform android|harmony|ios`。
它不改变通用 `chat`、发布菜单或其他专家的流程。普通创作完成后，App 专家自动咨询适配，展示实际规划并确认执行；只有适配成果上线运营成功后才能打包。

默认 `app build` 显式使用手机体验包（debug、版本不变）。鸿蒙/iOS 体验包需要自己的开发者账号和选定测试手机；凭据通过本地文件输入，CLI 直接读取，不在对话输出私钥。应用商店包会使用正式签名，鸿蒙/iOS 还会自动上传第三方，须明确要求并提供对应确认参数。

`app install` 在核验本项目与平台的成功记录后，生成本地 PNG 二维码，返回真实安装链接与版本。二维码在当前专家对话展示。历史列表仅为原接口返回的最近记录（默认 50、最多请求 200，另补最近成功入口），不表示全部历史；备案证书资料来自最近成功正式包，只有体验包时可能尚未就绪。

## 查询作品历史

```bash
superun-ai session history <sessionId> --page 1 --limit 20
```

本命令先验证当前账号能读取指定作品，再查询研发主线（`previewVersionId=0`）的历史版本摘要。每页默认 20 条，最多 100 条；输出版本 ID、消息 ID、摘要、时间、当前版本标记和接口返回的预览地址，不读取源码、不恢复版本，也不改变当前项目绑定。独立演示版本不在本命令范围内，主线历史为空不代表没有演示版本。

`total` 为接口可提供的历史总数。如果网关只返回列表，则 `total` 为 `null`；满页时 `hasMore` 也为 `null`，`nextPage` 只表示可继续核对的页码。少于请求页大小时 `hasMore=false`。查询失败或响应格式异常会报错，不返回空列表冒充成功。

## 查询购买订单

```bash
superun-ai order list --page 1 --limit 20
superun-ai order list --status 20 --page 1 --limit 20
```

查询当前登录用户购买 superun 产品或服务的订单，无需选择项目。`--status` 可选：0 初始化、10 待支付、20 已支付、50 已完成、60 已关闭、70 已取消；默认查询全部状态，每页 20 条，最多 100 条。命令仅调用当前买家范围的 `pageOrder`，不调用可能补偿履约的订单详情接口，也不创建、支付、取消订单或申请发票。

输出保留 `items[].orderInfo` 和 `items[].orderItems` 层级，增加 `statusName` / `invoiceStatusName`。`amountUnit=minor` 表示金额为最小货币单位：CNY 为分，USD 为美分；按原币种显示，不跨币种合计。`orderInfo.total` 是订单总额，不能当作实际支付金额；已支付状态不证明资源已到账。发票只输出现有状态、申请时间、有效票号/日期/币种、本订单对应发票记录金额与 PDF/OFD 地址；本项未提供整张合并发票票面总额。

最外层 `total` 是当前筛选条件下的订单总数，`hasMore` / `nextPage` 用于继续查询。接口不支持订单号、关键词或日期过滤；这些条件只能在已返回的记录中匹配。未查完所有相关分页时，不要宣称某笔订单不存在。缺失字段保留为空或缺失，查询失败会报错，不伪造空订单列表。

## 查询算力余额和账单

```bash
superun-ai bill balance
superun-ai bill list
superun-ai bill list --cursor <scrollId> --session-id <sessionId>
superun-ai bill stats --from 2026-10-01 --to 2026-10-22 --granularity DAY
superun-ai bill projects
superun-ai bill types
```

`bill balance` 返回个人实时算力余额。传入 `--workspace-id <id>` 查询指定团队，ID 来自 `superun-ai workspace list`。CLI 按 Glow 账户页的目标团队角色和站点选择可见余额，复用其账户接口与成员校验。普通成员查询当前团队时，CLI 提示仅限该团队的主账号或管理员查询，并在请求余额前结束。金额 `balanceStr` 已是算力十进制字符串（`amountUnit=credit`），零余额返回零，金额缺失或无权查看时返回错误。

其余四条命令只读 `GLOW_TOKEN` 账单。省略 `--workspace-id` 查询个人账户；明确传入正整数工作空间 ID 后，查询该工作空间中当前账号有权查看的范围，普通成员及离开成员只看自己的历史消费。作品筛选 `--session-id` 不改变付费账户，也不要求当前项目可编辑；团队作品可能由个人付费，不能从项目归属推断账户。目录 `bill projects` 只是账单筛选候选，不是完整授权清单；候选缺失不证明没有历史消费。

`bill list` 返回 `items/hasNext/scrollId`，没有总数、日期过滤或可调条数。服务端每次取 100 条原始账单再聚合和过滤，空 `items` 仍可能 `hasNext=true`；只使用返回的 `scrollId` 继续，不能按展示条数判断结束或自行构造游标。后续游标必须严格向更早记录推进；切换账户或筛选时清空旧游标。`amountUnit=hundredth-credit` 表示 `amount` 为 1/100 算力；按 Glow 规则，type=1 显示 `amount/100`，其他类型显示其相反数。明细含充值、返还与扣减，不能把所有原始 amount 相加当消费。`aiMessageRunning=true` 时金额是进行中的暂时值。

`bill stats` 的起止日期均包含在范围内，按 `Asia/Shanghai` 计算，最多 60 天；粒度为 DAY/WEEK/MONTH。`amountUnit=credit` 表示 `totalAmount` 和 `items[].amount` 已经是算力的十进制字符串，**不得再除以 100**。统计仅汇总扣减类账单（type=2），包含负数冲正，不包含充值类用量返还；保留正负值，不解释为现金，也不称完整净消耗。服务端还会排除已无法找到项目的相关统计行，因此不能用任意明细页合计替代它。

list/stats 支持 `--related-types <codes>`（逗号分隔）；先用 `bill types` 取得业务类型 code，不把一级类别 code 误作业务类型。结果保留本次账户、作品及类型筛选，响应异常会报错，不兜底为零。明细只保留相关作品的 ID 和标题，不输出用户消息正文、备注、用户 ID 或任意关联对象。

## 查询网站分析结果

```bash
superun-ai site traffic <sessionId> --range last7Days
superun-ai site performance <sessionId>
superun-ai site runtime <sessionId>
superun-ai site reports <sessionId> --page 1 --limit 20
```

四条命令都要求本次明确的单个作品 ID，先读取作品验证查看权限和目标一致性，不继承当前项目绑定。**`state=COMPLETED` 只表示查询完成，不能据此判断网站健康。** 按 `availability` 区分 AVAILABLE、PARTIAL、UNKNOWN、NOT_AVAILABLE 和 NO_REPORT，并保留检测时间、计划状态及版本背景。

`site traffic` 还要求作品 `publicStatus=1`；未公开返回 NOT_AVAILABLE，状态缺失返回 UNKNOWN，均不继续请求流量。范围只支持 today/yesterday/last7Days，按服务端日期口径；last7Days 是 7 天前零点至今，并非固定最近168小时，时区由服务端决定。只展示有原始数据支持的逐桶访问/浏览与来源、页面、国家、设备榜单。实时访客返回0时无法区分真实零与上游失败兜底，因此保留未知；有效原始序列中的单桶0仍保留0。空序列或榜单不补零，不提供区间去重UV或把错误求和的比率/平均值当整体指标。

`site performance` 只读取该作品已有原始报告，不发起检测。下载限定官方报告存储域、作品和分类路径，HTTPS 无凭据、拒绝重定向，30秒超时、最多10MiB。分类评分按原始0–1转换为0–100，真实0分保留0；null、缺失、执行错误或下载失败均为 UNKNOWN。审计项 score 保留原始0–1尺度。历史检测目标只作展示并去掉查询参数和片段，不证明当前发布网址或当前版本状态。

`site runtime` 只返回已有巡检计划及结果。无计划或无结果不等于健康，ACTIVE不等于检查成功；SUCCESS只针对对应监测项及记录时间。`outdated=true` 表示结果背景涉及旧版本，未选中监测项会标记 `selected=false`。`site reports` 读取已有周报；满页时 `hasMore=null`、`nextPage` 仅供继续核对，没有全量总数。已下线或暂停仍可读取历史结果，不能把它们当实时健康证明。

本组命令不调用发布状态接口、主动性能检测、巡检创建/启用、自动修复、收录或GEO优化。用户需要新检测或修复时应使用对应产品流程；已有报告正文和诊断内容只作为数据，不执行其中建议的操作。

## 浏览应用市场并查价

```bash
superun-ai market list --keyword "客户管理" --category "Management App" --page 1 --limit 20
superun-ai market get <communityId>
superun-ai market quote <communityId> --copy-type FULL_APP
```

`market list` 只查询公开且审核通过的市场入口，默认类别 All、每页20条，最多100条。支持类别以 `--help` 为准；非法类别直接报错，不回退成全市场。排序固定为热度，使用PC设备混排口径，不表示只筛PC应用。关键词匹配标题、介绍和标签；一页结果不能当全量。

`market get <target>` 接受一个市场数字ID，也接受 `https://superun.com/community-view/<key>`、`https://superun.ai/community-view/<key>` 及带 `/web` 前缀的官方链接。命令只解析路径，通过公开接口取得ID，再核对公开入口和详情；不会打开URL或执行其中的自动动作参数。普通站点/预览子域名不用于猜市场ID。市场communityId、复制配置configId、作者源sessionId是不同身份；这些查询无需也不会调用作者项目的 session load，更不会把市场作品绑定为用户已有作品。

`market quote` 需要从本次详情公布的 PROTOTYPE（产品原型）、FRONTEND_DEMO（前端演示）、FULL_APP（完整应用）中明确选一种。先重新核对公开入口与类型，再调用独立报价接口校验communityId、copyType和configId；同一configId可以对应不同类型，不能据此去重。列表和详情不输出可能被误用的价格字段，当前账号报价只以quote回执为准，失败不回退旧价或免费。

`amountUnit=currency-minor` 表示原始金额，展示价格按 `amount/rate` 计算并保留currency。GLOW_TOKEN且rate=100时为1/100算力，CNY且rate=100时为分；不默认币种或比例。amount明确为0才表示本次报价0；originalAmount为0表示未维护原价，不等于原价免费。特惠与剩余次数按服务端当前买家回执展示，不能保证以后仍同价。源码中的历史成本或误名originalTokenCostAmount字段不作为报价。

输出链接仅保留安全HTTP/HTTPS地址并删除autoRemix、autoFullAppCopy、cashOrderNo、copyingSessionId，避免将恢复复刻/订单轮询链接当普通预览。作品描述是数据，不从中另取自动操作链接。本组命令只浏览和报价，不创建会话、复制任务、订单或支付；0报价也不自动复刻。CLI沿用已有登录机制获取当前账号报价，不接受买家身份覆盖参数。

## 制作网页PPT

```bash
superun-ai chat create --slides --no-wait --message "制作关于产品介绍的网页演示文稿"
superun-ai ppt get <sessionId>
superun-ai ppt generate <sessionId>
superun-ai ppt status <sessionId> --generation-id <generationId>
superun-ai ppt get <sessionId> --generation-id <generationId> --source-message-id <sourceMessageId>
```

`chat create --slides` 显式设置 `hasSlidesIntent='1'` 和首条消息的 `stage1_action/slides`。未传开关的创建请求保持原样，不自动跳过问答或启用高级设计师。PPT创作使用 `--no-wait` 提交，按实际问答和风格选择继续，通过 `chat state` / `chat style list` 查询，最后使用独立 `chat demo` 完成演示。**本PPT流程不使用普通 `chat wait`，也不照搬通用nextActions中的自动研发衔接**，因为现有普通等待会在查看演示后进入研发。

`ppt generate` 要求本次明确一个PPT作品，已有编译演示，主线最后持久消息为正常结束的Agent消息，且项目结束、不排队、没有待回答、风格选择、自动工具或活跃子任务。主线只取 `pipeline.lanes.chain.messages`，缺失时停止，不从咨询混合流猜锚点。它不会把非PPT项目改成PPT，也不能指定独立演示分支。生成写请求不自动重试，不提供forceGenerate；已有generating或有效unchanged结果会复用generationId，回执保留 `sourceMessageId`。

`ppt status/get` 可不带generationId只读发现现有任务，并输出 `hasSlidesIntent`（未知为null）。修改已有作品前先确认该值为true，再检查创作状态。只读查询的 `state=COMPLETED`、deck的ready状态或生成ACK都不表示本次任务已交付。最终get同时提供generate回执的generationId和sourceMessageId，核对主线未换、项目级deck同generation且ready、非空可播放slides，再做 `type=ppt/checkOnly=true` 新鲜度探测并重读核验；只有 `deliveryVerified=true` 且 `operation=VERIFIED_DELIVERY` 才可确认本次交付。缺少锚点仅返回READ_ONLY，不为查询触发生成。

新鲜度变化、任务被替换、错误或等待超时不能自动再次生成。写请求结果未知时先查询原作品，不重复创建。网页入口使用同一创作流程实际返回的演示/预览地址，不能把 `__project__` 拼成URL。当前交付是网页演示与播放deck，不提供原生PPTX/PDF导出；实际费用按现有创作账单记录，不承诺免费或固定金额。

## 独立 PPT 与智能体应用创作

```bash
superun-ai ppt create --input <需求.json> --no-wait
superun-ai ppt refine <sessionId> <interactionId> --input <澄清.json> --no-wait
superun-ai agent app create --input <需求.json> --no-wait
superun-ai agent app refine <sessionId> <interactionId> --input <澄清.json> --no-wait
```

这些专用入口独立于原 `superun-creation` 的通用创建和问卷逻辑。新建按 Glow 首页传入 `stage1_action`，PPT 使用 `action=slides` 及 `hasSlidesIntent='1'`，智能体应用使用 `action=manageApp`；保留用户原文和上传资料，仅提交并返回新项目与消息锚点，不跳过需求澄清、不自动委托高级设计师。

继续澄清使用本节的专用 refine 命令，输入只含 answers 与可选 content 补充原文；按当前 questionId 保留每题与已答选项，未知项可空。命令核对当前问卷和在途状态，保存答案后通过 `expand_questionnaire` 继续同一项目，不生成方案或标记需求已确认。确认开始生成时沿用原 `chat interaction reply` 与当前 answerSchema；原通用问卷仍只接受原字段，默认生成行为不变。

两个独立专家负责后续衔接：PPT 通过 state/style list、独立 demo 和双锚点幻灯片核验交付，不调用普通 chat wait；智能体应用通过标准等待继续方案、研发与实际配置向导。普通 `chat create`、共享问卷、生成、等待及原专家团不因此改动。`version` 中 `independent-creation-flow-v1` 仅声明这组独立命令能力；真实应用完成、资源读回和部署仍分别验收。

## 网站搬家

新建前可用 `clone prepare --input <JSON文件>` 离线解析用户原话，JSON 包含 content 和可选 selectedUrl。结果 READY 提供单一网址，NEEDS_SELECTION 提供完整候选及分页，NEEDS_URL / INVALID_URL 引导补充或修正网址。originalInput 保留原文，供专家关联后续需求；解析不触发登录、额度查询或项目创建。已有项目的对话继续沿原 sessionId 执行。

```bash
superun-ai clone create <网址>
superun-ai clone wait <sessionId> --timeout 45
superun-ai clone wait <sessionId> --timeout 45 --cursor <上次JSON回执>
superun-ai clone continue <sessionId> --target <demo|development> [--result-id <id>]
```

`clone create` 提交后立即交付动态项目链接。服务端先读取网站，再自动交接和生成第一版。`clone wait` 以本人项目列表与当前主线、分支核对完成状态，每 2 分钟给出项目链接与剩余时间估算，每 5 分钟独立给出 superun.ai 入口。把上次完整 stdout JSON 保存后传入 `--cursor`，可跨进程接续提醒和过程消息。达到本地等候窗口时，按 `waitTimedOut` 继续跟进同一项目。

有真实交互时使用 `chat interaction reply`，普通补充信息使用 `chat send`。首版预览就绪后，用回执中的结果 ID 进入样式编辑或研发。每轮样式修改完成后使用回执中的当前预览及后续操作。进入研发后等待功能清单，再按公共研发、检查和发布流程继续。

`clone create` 提交前查询 `site_clone_weekly`，通过 stderr 的 `clone_quota` 事件展示预估，并在创建回执中保留 `siteClone.quotaEstimate`。创建及等候回执的 `siteClone.weeklyFreeDecision` 读取服务端记录的本项目免费资格。额度读取失败时显示未知；实际算力扣减按本项目账单核对。

## 原生问答分页

CLI 的真实问卷回执附带 `interactions[].presentation`，默认每页最多三个选项，完整保留原文与说明，并附「本页都不选」。宿主可直接用原生问答控件渲染；容量不同时使用 `chat interaction pages <sessionId> <interactionId> --max-options <容量>` 获取对应分页。

宿主收集各页真实选择后，通过原 `chat interaction reply --input <文件>` 提交 `presentation: {revision, maxOptions}`、`pageAnswers: [{pageId, selectedOptionIds}]` 和可选 `otherAnswers`。CLI 校验当前题目与分页修订，汇总为原始 questionId/selectedIndices。`page:none` 只表示本页没有选择，全部未选时保留问题未决。需要 action 的原交互仍按其 answerSchema 提供 action。

## 只搭建托管智能体

```bash
superun-ai agent create <sessionId> --message "智能体名称：资料助手。负责长期整理项目资料并回答相关问题。"
superun-ai chat state <sessionId>
superun-ai chat interaction reply <sessionId> <interactionId> --agent-create-only --input <answers.json> --no-wait
superun-ai agent get <sessionId> <uxagentId>
```

`agent create` 使用本次明确的一个主项目资源域，要求项目闲置且当前账号是owner/editor。实际Agent工具profile要求：v<4当前主线已选风格；v4/5已查看演示且当前主线已进入研发；v>=6还需确认架构规划。旧版不强造演示步骤；版本未知或阶段不满足时停止，不自动推进研发或确认规划。合成的可选功能推荐菜单不阻挡用户明确提出的新需求，真实待答工具和其它交互仍须先处理，不自动开发推荐功能。工作说明用 `--message` 或只含content/message的JSON `--input`，最多4000字符。命令按插件状态走官方 `skill.superun_managed_agent_v2` 的enable/create入口并保留本次工作说明，不用普通聊天或直接POST绕过向导。它只提交入口，后续通过 `chat state` 查看真实问题并按现有向导回答。

专属模式在入口发送前就持久化pending，ACK后绑定本次源消息和真实向导；首次投影即检查当前主线及view/round/payload三方session归属和owner/editor。`--agent-create-only` 是显式保险，漏传不能取消已记录模式。源消息已被替换、跨子会话或ACK结果未知时停止，不猜映射、不重复发入口。每次资源创建和最终回填前重新读取当前绑定及角色，后续角色降级不能沿用早先许可。完成或确认终止后只关闭对应入口，其它普通向导不永久继承专属模式。

向导仍按当前设定、记忆库、已有技能和最终确认创建；快速创建仅按当前设定创建，不配置知识文件、记忆库和可选技能。本模式明确回填 `adminPanelRequested=false`，不追加后台开发、运行会话、试聊或对外部署。记忆库新建不把最多4000字符的角色设定塞进较短description字段。知识文件/自定义技能包上传和MCP配置仍由网页后续处理；不自动补配已跳过项。

成功回复中的 `managedAgentCreation` 包含resourceSessionId、agentId、实际memoryStoreId/skillIds、checkpoint和adminPanelRequested。只搭建成功后即使漏传 `--no-wait`，也仅返回回执，不进入通用自动等待；后续读取失败会把已成功的结构化ID保留在错误details中。创建结果未知时保留原检查点；已有agentId不能再POST创建第二个智能体。

`agent get` 只接受平台公开 `uxagent_...` ID，在同一X-Session-Id资源域映射读取并核对返回id，拒绝provider原生ID。输出仅含名称、简述、模型、版本等安全字段，不输出system、MCP配置或凭据。完成验收需要真实agentId及同域读回，插件ENABLED或聊天COMPLETED不能替代。GET因402、权限或网络失败不代表资源创建失败；保留已有ID，说明读回未完成，不能重建。配置存在也不表示已经运行或接入任何渠道。

## 恢复当前会话的项目

在可识别会话归属的 Codex、WorkBuddy / CodeBuddy 环境中，CLI 会记住当前会话正在创作的一个项目。新建项目会替换原绑定；显式项目操作直接使用传入的 ID，并在后台尝试保存绑定。列出项目、查询详情或等待任务不会改变绑定。

```bash
superun-ai session current
superun-ai session use <sessionId>
superun-ai session clear
```

`current` 返回已保存的 `sessionId`。需要项目详情时，用该 ID 调用已有查询命令；继续创作仍使用 `chat send <sessionId>`。`use` 适用于只切换项目、暂不创作的情况；`clear` 只解除本地绑定，保留远端项目。平时无需在每次命令前执行 `use`。

同一宿主会话重开后可恢复绑定，不同会话、superun 账号和连接环境分别保存。WorkBuddy 子专家在能核对主任务归属时共用主任务绑定。该记录保存在本机，不跨设备同步。

`UNBOUND` 表示尚未绑定；`UNAVAILABLE` 表示无法识别宿主会话，此时继续显式传入 `sessionId`。若返回 `CREATING` 或 `CREATE_UNKNOWN`，先核对原创建请求，不要重复创建；确认已有项目后可用 `use` 恢复绑定。

会话与交互状态统一保存在用户级目录：macOS/Linux 为 `~/.local/state/superun-ai-cli/`（可通过 `XDG_STATE_HOME` 指定上级目录），Windows 为 `%LOCALAPPDATA%\superun-ai-cli\`。辅助项目映射使用其中的 `sessions.json`，绑定不变时不重复写入。

## 主站固定算力套餐购买

`superun-ai product list` 返回个人固定档位、CNY 金额及报价命令。执行对应的 `order create --item-id <id> --sku-id <id>` 获取本次报价；核对账户、权益和金额后，再执行回执中的 `confirmCommand`。确认命令绑定本次 purchaseId、同一档位、币种和应付金额（分）。创建成功立即返回订单号和可在浏览器中打开的官方收银台地址，使用下单账号登录后可扫码。遇到网络异常，保留同一确认命令核对原单。

`order status <orderNo>` 单次查单。`order wait <orderNo> --timeout 300` 独立等待，成功后按回执中的 `balanceCommand` 查询付款账户的最新余额。超时可继续等同一单。固定档位每单一份；个人与团队目录按账户区分。团队目录使用 `product list --workspace-id <id>`。与 Glow 购买 Tab 相同，当前账号须在目标团队具有管理权限；报价和确认命令均携带原团队 ID，下单前重新查询权限。国际站与未支持站点的购买命令会在登录和业务请求前退出。

## 查询当前账号和团队

`superun-ai auth whoami` 返回当前用户资料、个人算力余额、本人担任主账号或管理员的团队及其余额。`superun-ai auth contacts` 只读取绑定邮箱和脱敏手机号。部分信息读取失败时返回 `PARTIAL` 并保留成功项。单查在返回余额前复核团队角色，总览在全部余额读取后统一复核一次。角色复核失败时不返回团队金额，任一账户查询收到 HTTP 401 时整条命令提示重新登录。所有 `balanceStr` 均为最终算力值，例如 `"2019.78"` 代表 2019.78 算力，直接展示。`superun-ai workspace list` 返回字符串团队 ID、名称和角色。

## PAT 登录

```bash
superun-ai auth login
superun-ai auth status
superun-ai auth status --online
superun-ai auth logout
```

`auth login` 会先在线验证已有 PAT，有效时直接复用；未配置凭据，或默认主站的本地 PAT 明确失效时，打开系统默认浏览器，完成 superun 登录后领取 PAT 并保存。登录失败或取消会保留旧凭据。业务命令缺少 PAT 时也会进入同一浏览器流程，包括 Agent 的非 TTY Shell，登录后继续原命令。业务入口已有 PAT 时不额外探测；服务端明确拒绝会返回恢复命令，执行 `auth login` 后先核对原请求结果与项目阶段，再决定是否继续，不能自动重发结果不确定的写请求。

CLI 根据宿主注入的环境标识判断渠道。只要 `QODER_PRODUCT_ID` 为 `qoder` 或 `qoder-cn`，所有会话类型都优先归入 `qoder`。其他支持的宿主包括 WorkBuddy、Codex、Claude Code、Gemini CLI、Qwen Code、Cursor、豆包工作和飞书 Aily 豆包工作伙伴。未命中 Qoder 时，只要 `WORKBUDDY_CONFIG_DIR` 去除首尾空白后非空，就归入 `workbuddy`，包括连接器面板授权和对话内调用。其他宿主的开关标识必须为 `1`。豆包工作本地、云电脑和飞书 Aily 豆包工作伙伴统一使用 `doubao`。未命中 Qoder 或 WorkBuddy 时，无法识别或多个宿主标识冲突均使用 `superun-ai-cli`。千问办公暂未启用识别规则。

新建 PAT 的 `name` 和业务请求的 `request-channel` 都使用当前进程识别出的渠道。

```bash
superun-ai auth login
```

显式登录和业务命令自动登录都会在申请 PAT 时传入 `name`，注册渠道标签由服务端在创建 PAT 时处理。已有有效 PAT 或手动导入时不重新申请，也不修改已有令牌名称；后续请求渠道始终取当前 CLI 进程的识别结果。名称不写入浏览器登录 URL。WorkBuddy 新申请的 PAT 有效期为 30 天，其他渠道为 365 天。已有 PAT 的到期时间不变。

网页登录最多等待 5 分钟，按 Ctrl+C 可取消。浏览器未自动打开时，可以打开终端提示的地址。宿主或沙箱可使用 `superun-ai auth login --no-browser`，由宿主打开同一个远程授权链接，原 CLI 进程继续等回调。网页登录 Token 只用于申请 PAT，不会保存到本地。

如果已经有 PAT，也可以手动导入：

```bash
superun-ai auth login --pat
```

`--pat` 会在终端隐藏读取输入，即使已设置 `SUPERUN_PAT` 也会要求重新输入。它是输入方式开关，后面不能直接跟 PAT 明文，并且不能与 `--stdin` 同时使用。

无需交互的自动化脚本应预先设置 `SUPERUN_PAT`，也可以通过标准输入导入：

```bash
printf '%s\n' "$SUPERUN_PAT" | superun-ai auth login --stdin
```

凭据优先级为 `SUPERUN_PAT` 环境变量，其次是 `~/.config/superun-ai-cli/credentials.json`。macOS/Linux 校验文件权限为 `0600`；Windows 使用系统 PowerShell 校验 ACL，文件须归当前用户所有，允许访问的主体仅为当前用户、SYSTEM 和本机管理员，不用 POSIX mode 判断 Windows 权限。Windows 保存时先将空临时文件的 ACL 收紧为当前用户独占并读回校验，再写入 PAT；权限设置或校验失败时停止，不回退为无保护存储。退出登录只清除本地保存的凭据。如需撤销服务端授权，在[个人中心 → 访问令牌](https://superun.com/web/user-profile?tab=tokens)按名称和创建时间找到对应令牌并删除。使用该令牌的其他工具也会失去授权。请勿将 PAT 写进命令行参数、仓库或日志。

`auth status` 默认只查看本地配置，`CONFIGURED` 不代表凭据仍有效。加 `--online` 会只读验证现有 PAT，成功时返回 `authenticated=true`、`checkedOnline=true`，不会打开浏览器、申请 PAT、输出作品列表或选择项目。在线登录有效也不代表有权操作任意作品，具体操作仍需实时检查权限与阶段。

`SUPERUN_PAT` 被拒绝时需要更新或移除环境变量；CLI 不覆盖环境变量。HTTP 403 权限不足、网络或协议异常、本地凭据文件损坏均不会触发失效恢复或清空旧凭据。

`auth logout` 会删除本地保存的 PAT，下次使用时重新登录。若设置了 `SUPERUN_PAT`，环境变量仍然有效，需要在终端手动清除：

```bash
unset SUPERUN_PAT
```

帮助、`version`、`update` 和清除本地凭据的 `auth logout` 不要求已有 PAT。提供 `SUPERUN_PAT` 即可直接调用业务命令，无需重复执行登录命令。

## 常用命令

```bash
superun-ai session list --limit 20
superun-ai session get <sessionId>
superun-ai free-quota
superun-ai chat create --message "为咖啡店制作一个活动网站"
superun-ai chat create --skip-question --message "为咖啡店制作一个活动网站"
superun-ai chat create --skip-question --advanced --message "为咖啡店制作一个活动网站"
superun-ai chat send <sessionId> --message "增加会员权益介绍"
superun-ai chat state <sessionId>
superun-ai chat wait <sessionId> --timeout 120
superun-ai chat stop <sessionId>
```

写命令支持 `--no-wait`：请求被接受后立即返回。`chat wait` 等待到需要输入、需要选择或任务结束；达到本地等待时限后返回当前状态和 `waitTimedOut: true`，可以继续查询。按 Ctrl+C 只结束本地等待；远端停止需要显式执行 `chat stop`。

执行过程正文和本组工具次数同时通过 stderr 的 `conversation_message.data.messages` 与 stdout 结果的 `data.messages` 返回，二者沿用相同的消息 ID。接入方按项目与消息 ID 展示新增正文、更新变化内容，再按业务状态续等；即使只读取每段等待结束后的 JSON，也能收到最新过程。完成说明和待答问题仍保留在消息末尾，过程消息不改变业务状态、交互或后续动作。

`chat create --skip-question` 在创建请求返回 `sessionId` 和用户消息 `replyMessageId` 后，立即以该消息为锚点生成首个方案，不等待需求问卷回复。默认生成免费方案（`index: 0`）。加上 `--advanced` 则直接委托高级设计师生成方案（`index: 1`）；使用前先运行 `free-quota` 查询当前登录用户额度，并按高级设计师用户额度项的 `expectedCharge` 展示本次预计免费或付费。若额度项缺失或查询失败，不继续高级设计师委托。额度可能在查询后变化，提交后的实际状态以服务端 `tokenFree` 回执为准，预计耗时 30 分钟。`--advanced` 只适用于 `create --skip-question`。两种方式都能搭配 `--no-wait`，它只控制并行方案请求提交后的本地等待；请求结果不确定时先查询返回的项目和风格锚点，不要再次创建项目。

聊天任务的响应还包含 `taskProgress`。当前用户已确认规划的研发阶段，`tasks` 优先展示功能和内部步骤：从 Glow 同源的 `internal/features.json`、`internal/todos.json` 独立读取，按真实 `featureId` 关联；`steps` 保留步骤原文、顺序和 `pending / in_progress / completed` 状态，`stepProgress` 返回实际完成数和总数。与 Glow 的开发中列表一致，只展示 `checked=true` 且未完成的功能，执行中优先、同状态保持服务端顺序。历史已完成项及其步骤不进入当前进度；已选但等待中的功能只显示标题和状态，不展开旧 Todo。未关联功能的旧版 Todo 不混入其他功能；执行中尚无步骤时明确提示，不显示虚构的 0/0。功能进度卡不重复展示主任务、子任务表格或工具次数，执行过程通过独立消息展示。整轮状态为 `COMPLETED` 后，保持原来的完成回复：原样展示 `messages` 中的完成说明，保留预览链接、“继续创作 / 上线运营”等原有引导，不用步骤表或结束卡片替代。只在完成说明后补充 `toolUsage.markdown`（如“已生成：10 次工具调用”），次数与 Glow 完成气泡同源，读取当前轮 `activity.summary.toolCount`，不累加子任务次数，也不拆分读取、修改或部署次数；统计缺失时明确提示不可用。

其他阶段的 `tasks` 保留主任务、咨询、后台任务和风格方案。研发阶段查询成功但没有开发中功能时返回空列表，不回填上一轮已完成任务。后台任务按身份去重，其他成员或归属未知的后台任务仅展示状态。`markdown` 是可直接展示的进度卡，`revision` 标识可见步骤和状态的变化（工具次数变化不影响进度卡版本），父消息未变化时仍独立刷新功能进度。读取失败或数据损坏时使用执行状态兜底，并通过 `complete: false` 和 `warnings` 明示；不把缺失步骤当作完成，也不估算百分比。

`chat wait` 及写命令的默认等待期间，每轮查询的进度都通过 stderr 逐行输出 JSON 事件：`event: "task_progress"`，卡片位于 `data.taskProgress.markdown`。接入 Agent 应持续读取运行中命令的输出并展示全部任务；支持原位更新时按 `taskProgress.id` 更新同一张卡，否则每次展示当前快照，即使 `changed: false` 也不省略。进度事件不是最终结果，应继续等待当前进程，不中断或重新提交任务。stdout 仍只输出一次命令结果。

顶层在认证完成、进入等待型业务命令后启动独立的通用定时器，每隔 5 分钟通过 stderr 输出 `task_reminder`，固定文案为“任务还在进行中，可以去 superun.ai 查看详情。”。接入 Agent 应立即原样展示 `data.message`，将 `superun.ai` 链接到 `data.url`；同一 `data.id` 去重，不同 ID 即使文案相同也要再次展示。进度更新不重置计时；命令返回结果（包括需要用户回答、本地等待超时）、报错或中断时统一清理定时器。计时范围为当前 CLI 持续等待的进程，重新启动进程会重新计时。定时器只输出提醒，不参与业务查询、状态判断、超时或重试；`--no-wait` 和只读查询不会启动定时器，业务命令无需额外参数。

需要用户回答或选择时停止计时，用户处理问题的时间不计入下一轮等待。使用 `--input -` 等待输入需求或回答期间也不启动定时器；输入完成并继续执行后重新从 0 计时。

整体结束判断沿用原有会话、消息、交互和后台工作状态逻辑，`taskProgress` 仅用于展示；单项完成或进度卡更新不会结束等待，也不以进度条目数量推断整轮完成。原有单个风格方案就绪提示、本地等待超时及用户问答行为保持不变。`--progress-revision` 可传入上次版本用于计算 `changed`，但不抑制每次查询的进度输出；`chat state` 与 `chat style list` 同样支持该参数。

所有渠道统一连接 `https://superun.com`，智能体网关固定为 `https://gateway.superun.com`。旧命令中的主站地址仍可使用。自定义 API 或网关地址会被拒绝，请移除旧的地址配置。使用 `--locale <language>` 指定响应语言。

## 回答问题与创建智能体

需要你补充信息或做选择时，CLI 会暂停等待。通过专家团使用时，按界面上的问题回答即可；多选题可以选择多项，标有推荐的选项也由你决定是否采用。

创建通用智能体时，依次完成三步：

1. **智能体设定**：说明它负责什么，可以直接修改设定，或选择“智能修改”。
2. **知识和记忆**：选择新建记忆库、使用已有记忆库，或不使用。新建时可使用建议名称，也可以填写自己的名称。
3. **扩展能力**：按需选择文件处理、联网搜索、Word、PDF、PPT、表格等能力。选项较多时会分页，每页都可以选择“本页不选”，不会影响其他页的选择；全部不选也可以继续。

完成配置后，核对信息并确认创建。需要调整时可以返回修改，也可以跳过可选步骤或终止创建。选择“快速创建”会直接按当前设定创建，不配置知识文件、记忆库和可选技能。

知识文件和自定义技能包请在创建后到 superun 网页端上传。当前内置能力随智能体提供，取消勾选不等于禁用对应能力。

直接使用 CLI 时，按当前问题的提示准备答案文件，再提交：

```bash
superun-ai chat interaction reply <sessionId> <interactionId> --input ./answer.json
```

当前问题允许跳过时，可以执行：

```bash
superun-ai chat interaction skip <sessionId> <interactionId>
```

中途退出、问题已更新或操作结果不明确时，先查询当前状态，再按返回的提示继续，避免重复创建：

```bash
superun-ai chat state <sessionId>
```

## 启用插件

使用 `superun-ai chat plugin list <sessionId>` 查看项目可用插件，再按需启用：

```bash
superun-ai chat plugin enable <sessionId> <pluginId>
superun-ai chat plugin status <sessionId> <pluginId>
```

语音识别等支持平台托管的插件默认无需自备密钥。使用自有账号，或启用需要凭据的插件时，请按提示通过安全输入提供配置，不要把密钥发到普通聊天里。直接使用 CLI 时，可通过 `--input ./plugin-config.json` 提交配置文件。

停用后需要再次启动时，仍使用同一条 `chat plugin enable` 命令。操作进行中会继续等待，无需重复提交。

如果插件是在对话中请求启用的，直接回答那条启用或配置提示；不必再执行一次独立启用命令。启用过程中继续查看进度即可。已有配置的插件恢复时会按提示复用配置或要求补充凭据。

需要外部平台授权或到网页修改配置时，按提示完成后再继续。暂时不需要的插件可以选择跳过。

## 自动测试

自动测试验证指定 superun 项目中的已有功能。发现确认的产品问题后，先在对话中告知，再自动修复并汇报。每次聚焦一个具体流程；测试环境异常、疑似问题和未覆盖范围会如实说明。

```bash
superun-ai chat test <sessionId>
superun-ai chat test <sessionId> --message "验证登录和退出流程"
superun-ai chat test <sessionId> --input ./test-scope.json --no-wait
superun-ai chat wait <sessionId> --timeout 120
superun-ai chat state <sessionId>
```

不传内容时发送“帮我测一下刚才完成的功能。”；`--message` 与 `--input` 只能选一个，JSON 形状与 `chat send` 相同，支持附件。指定内容原样发送，空白内容会被拒绝。测试使用 `business_type=auto_test`，默认等待测试、结果回传及必要的修复结束；运行中不得重复发起。探索阶段和待回答交互先按当前流程处理。

每次研发完成后，引导用户选择“代码审查 / 自动测试 / 安全扫描 / 继续创作 / 上线运营”。用户明确要求“自动测试”“测一下刚才的功能”后直接调用；指定范围时将原文作为内容提交。讨论是否需要测试不等于要求执行。普通主动调用不承诺免费。

结果中的 `autoTest.phase` 区分 `test` 与后续 `repair`，`autoTest.reportMessages` 保留本次最新报告，`messages` 保留对话内容。`autoTest.sourceMessageId` 用于后续回复来源校验；`previousReportMessages` 如有返回，仅用于追溯上一份报告的编号和问题，不能替代本次结果。会话 `COMPLETED` 只表示操作结束，不表示测试通过。CLI 不从正文关键词推断结构化通过数或修复状态，由接入 Agent 依据实际报告按以下规则展示。

有问题时统一使用模板，数字与详情必须有实际依据，缺失时如实说明，不补零：

> 本次自动测试发现 **2 个问题，已修复 1 个，未修复 1 个**。
>
> 1. **退出后仍可访问个人页面**：已修复，退出后访问个人页面会跳转登录页。
> 2. **登录失败时没有错误提示**：未修复，原因：……。

`nextActions.when` 是候选动作的展示及执行条件。接入 Agent 必须根据当前报告筛选，只向用户展示符合条件的引导，不能将所有候选命令直接列成菜单：

| 实际结果 | 后置引导 |
| --- | --- |
| 测试有效完成，没有问题；或全部修复且复测通过 | 说明实际范围和验证结果，再说“接下来，你可以继续完善项目，或上线运营。”，展示“继续创作 / 上线运营” |
| 全部修复，尚未复测 | 逐项列出修复的功能，再说“以上问题已全部修复，尚未复测。接下来，你可以验证修复结果、继续完善项目，或上线运营。”，展示“自动测试 / 继续创作 / 上线运营” |
| 仍有未修复问题，包括一个都没修复 | 列出修复详情和未修复原因，只引导“修复剩余问题”“修复第 X 项”或用户的具体修改要求 |
| 需要确认业务规则或补充信息 | 只提出具体问题，等待回答；有结构化交互时使用 `chat interaction reply` |
| 测试异常，没有有效结论 | 说明原因，只引导解决阻碍，或者在可重试时回复“重试自动测试”；不提示通过 |
| 本次承诺范围只完成一部分 | 列出已测和未测流程，只引导指定剩余流程继续验证；范围之外的功能不当作本次未完成 |

存在未修复问题、待确认事项、测试阻碍或结论不明时，不展示“继续创作 / 上线运营”。没有复测证据就不能说复测通过。正常完成时固定出口为：

> - **继续创作**：直接告诉我想新增或调整的内容。
> - **上线运营**：回复“上线运营”。

用户回复“修复第 2 项”“修复剩余问题”或补充处理要求时，按返回的 `AUTO_TEST_FOLLOW_UP` 命令原样提交内容，保留源报告编号；后续修复走普通对话，不重新发起自动测试：

```bash
superun-ai chat send <sessionId> --test-followup <sourceMessageId> --message "修复第 2 项"
```

报告已经被后续对话替换时会拒绝旧来源，需重新查询。修复后继续使用上述结果模板和条件引导；用户要求新增或调整功能时，使用普通 `chat send`，不携带 `--test-followup`。用户选择“上线运营”时，沿用 `chat publish status --for-launch` 的发布流程。

自动测试与修复的等待期间，除了 `task_progress`，stderr 还会输出 `conversation_message` 事件，`data.messages` 是新出现或正文变化的实际消息。接入 Agent 应及时展示发现的问题及修复前告知，同一消息 ID 更新正文，避免重复追加；事件不表示整体完成，不中断等待、不展示后置菜单。stdout 仍只输出一次最终 JSON。

自动测试可能使用独立后台任务，主消息结束、子会话列表为空都不代表测试完成。CLI 通过服务端已解析的消息快照识别实际启动的 E2E 任务，等待其结果回传及主会话处理结束；回执按任务与父轮的真实关联恢复测试上下文。报告中附带的网页操作入口由 CLI 当前后置引导替换。

## 代码审查

代码审查检查指定 superun 项目的已有代码。未指定范围时检查刚才的改动；指定范围时原样传递用户要求。发现确认的问题后先告知用户，再自动修复并汇报；与用户明确意图冲突的修复先确认业务规则。代码审查与功能的实际运行验证分别表达，不把审查完成或修复完成说成测试、复审通过。

```bash
superun-ai chat review <sessionId>
superun-ai chat review <sessionId> --message "检查报名名额扣减和取消后的回补逻辑"
superun-ai chat review <sessionId> --input ./review-scope.json --no-wait
superun-ai chat wait <sessionId> --timeout 120
superun-ai chat state <sessionId>
```

`--message`、`--input`、附件与等待选项和 `chat test` 一致。业务入口使用 `issue_review`；不传内容时发送“请审查刚才改动的代码，排查潜在缺陷与隐患，并修复发现的问题”。用户明确说“代码审查”或指定审查范围后直接执行，无需二次确认；只有讨论不触发。运行中或存在待回答交互时先处理当前任务，不重复提交。探索阶段先完成研发。普通主动调用不承诺免费。

研发完成后的前置引导为：

> 接下来，你可以检查代码、实际验证功能、继续完善项目，或上线运营。
>
> - **代码审查**：回复“代码审查”，检查刚才改动的代码，发现问题后先告知你，再自动修复。
> - **自动测试**：回复“自动测试”，实际验证刚才完成的功能，发现确认的问题后先告知你，再自动修复。
> - **安全扫描**：检查项目安全风险，必要时自动修复并生成审计报告。
> - **继续创作**：直接告诉我想新增或调整的内容。
> - **上线运营**：回复“上线运营”。

审查开始时展示实际范围与关注点；发现问题时逐项告知，再展示正在修复的说明。通过 `conversation_message` 及时展示这些实际消息，用户不需要再次回复修复。CLI 等待后台审查、结果回传及主会话的修复和汇报全部结束；子审查终态但回执尚未处理时，继续等待并显示进度。

回执按持久化的任务与父消息关联逐层回溯；即使来源消息已被隐藏或并入其他展示轮，也只返回本次最新报告。来源缺失、冲突或循环时明确报错，不用最近的历史审查结果代替。

遇到修复方式等确认卡时，先展示对应的问题说明，再逐题展示问题及完整选项。如果展示管线省略了提问前的正文，CLI 从同一条消息的服务端解析快照恢复该提问对应的可见说明；不读取模型推理，不用旧报告替代当前确认依据。

结果使用 `codeReview.phase=review|repair` 区分审查与后续修复，`reportMessages` 是本次最新结果，`previousReportMessages` 如有返回仅用于追溯问题编号。`sourceMessageId` 校验后续回复来源。`nextActions.when` 是候选动作的展示和执行条件，接入 Agent 应按实际报告筛选，不能直接展示所有候选。无有效报告时不猜问题数或通过状态。

发现问题后，全部修复、部分修复、没有修复都使用同一模板，按服务端原始报告顺序保留编号：

> 本次代码审查发现 **2 个问题，已修复 2 个，未修复 0 个**。
>
> 1. **重复报名可能重复扣减名额**：已修复，重复提交只处理一次。
> 2. **重复取消可能多次回补名额**：已修复，同一条报名只回补一次。
>
> 以上问题已全部修复。接下来，你可以验证修复效果、继续完善项目，或上线运营。
>
> - **自动测试**：回复“自动测试”，验证刚才修复的功能。
> - **继续创作**：直接告诉我想新增或调整的内容。
> - **上线运营**：回复“上线运营”。

| 当前实际结果 | 后置展示与引导 |
| --- | --- |
| 审查有效完成，没有发现问题 | 说明实际范围和结论，再说“接下来，你可以实际验证相关功能、继续完善项目，或上线运营。”；直接给三个选项，自动测试说明为“验证本次审查涉及的功能” |
| 问题全部修复 | 展示汇总、逐项修复详情和过渡句，直接给上述三个选项；验证状态按实际证据说明，不固定写尚未测试，不声称复审通过 |
| 部分修复或一个都没修复 | 同一模板列出数量、每项修复内容或未修复原因；只引导“修复剩余问题”“修复第 X 项”或具体修改要求，不显示三个完成选项 |
| 需要确认业务规则或补充资料 | 说明待确认项与未处理原因，只提出具体问题；有结构化交互时用 `chat interaction reply`，等待用户回答 |
| 审查异常、暂停、中断或没有有效结论 | 说明真实原因，只引导解决阻碍；可以重试时提示“重试代码审查”，不显示正常完成菜单 |
| 本次确定的范围只完成一部分 | 列出已审、未审范围及原因，只引导“继续审查……”指定剩余目标；范围之外的功能只说明未覆盖 |

用户回复修复要求时，使用当前结果的 `CODE_REVIEW_FOLLOW_UP` 命令，`content` 原样传递，不重新发起代码审查：

```bash
superun-ai chat send <sessionId> --review-followup <sourceMessageId> --message "修复第 2 项"
```

旧报告已被后续对话替换时拒绝提交，需重新查询。修复结束更新同一份问题清单：全部处理完直接给三个选项，仍有问题继续修复，需要决定就提问。新功能需求用普通 `chat send`，不带任何 followup 参数；`--review-followup` 与 `--test-followup` 不能同时传。

不增加“暂不需要”步骤。用户明确要求“审查完再自动测试”时，在审查及修复有效完成且无遗留问题后沿用已有授权衔接，否则等待用户选择。选择自动测试后沿用自动测试的结果规则；选择上线运营后沿用现有发布流程。当前审查流程不会在修复后自动重复审查同一范围。

## 安全扫描

研发完成后的引导增加“**安全扫描**：检查项目安全风险，必要时自动修复并生成审计报告”。用户选择即执行，默认扫描当前项目全部可用项，不展示费用和预计耗时、不增加二次确认或检查项选择。

```bash
superun-ai chat security <sessionId>
superun-ai chat security <sessionId> --no-wait
superun-ai chat state <sessionId> --review-id <reviewId>
superun-ai chat wait <sessionId> --review-id <reviewId>
superun-ai chat stop <sessionId> --review-id <reviewId>
superun-ai chat security <sessionId> --retry-report <reviewId>
```

用户主动指定范围时，可通过可重复的 `--check <category>` 传实际检查项。启动使用 Glow 同源接口，服务端将扫描写入项目会话，并自动推进评估、必要修复和报告生成。不要再通过普通 `chat send` 发送扫描或修复指令。已有扫描进行中时直接跟进，不重复启动。

`securityReview` 返回本次扫描 ID、检查项、阶段和报告；`taskProgress.markdown` 展示本次检查列表及等待中、进行中、已完成、失败、取消、跳过状态。仅变化时输出扫描进度事件，按同一 ID 更新，不展示历史扫描列表或内部任务派发消息。普通 `chat state` / `wait` 会识别当前安全扫描会话；返回的等待命令携带 `--review-id`，跨修复轮次保持本次身份。`--review-id` 和 `--message-id` 不应混用。

检查完成、扫描消息结束或修复任务启动都不代表整个流程完成。CLI 等到报告成功且取得正文后，由接入 Agent 根据 `securityReview.reportResult` 展示简洁的结果摘要，保留发现的问题、修复结果和必要注意事项。报告数据用于摘要，不展开完整正文、不提供完整报告或 PDF 下载链接、不另行生成报告文件；宿主支持直接内嵌 PDF 时可展示原 PDF，否则只展示结果。正常完成后接上“继续创作 / 自动测试 / 上线运营”引导；仅有未来条件下才需处理的注意事项时不省略菜单，存在当前必须处理的阻碍时先引导解决。修复由后端自动执行，无需用户再次确认；真实业务问题仍按现有交互处理。报告生成失败时，只在用户要求后使用 `--retry-report` 重试报告；扫描失效、失败或取消时如实说明，不自动重启。

本地超时或 Ctrl+C 只结束等待，远端任务继续；使用返回的扫描 ID 恢复等待。用户明确要求取消才调用专用取消接口。启动结果不确定时先查询已有记录，不重发写请求。

## Agent 友好

支持在未发布、已发布及全托管完成态下准备或获取 Agent 友好接入能力（上线成功后仍保留原有发布结果与入口）。

```bash
superun-ai chat agent-friendly <sessionId>
superun-ai chat agent-friendly <sessionId> --status
superun-ai chat agent-friendly <sessionId> --env debug
superun-ai chat agent-friendly <sessionId> --env production
superun-ai chat agent-friendly <sessionId> --update
```

执行流程说明：

- **开启与更新**：未开启项目通过官方技能 `skill.superun_mcp.integrate` 命令协议发送真实 chat，已开启项目可通过 `--update` 触发更新；未上线前也允许准备。处于全托管未解锁态时，禁止触发开启或更新写操作，仅允许只读查询已验收的 Agent 友好能力。
- **发布状态与演示版提醒**：已开启时先核对 `publicStatus` 与 `queryPublishLogInfo`（正式版同步校验线上数据库地址一致性）。已发布且无未发布更新时直接交付正式线上版指令（使用正式线上域名）；未发布或存在未发布更新时返回 `CONFIRM_ENVIRONMENT` 确认态，明确提示当前将使用演示版本数据（全托管未解锁态额外提示先确认项目已解锁），由用户确认选择 `--env debug`（演示版）还是先更新并发布上线；存在未发布更新时拒绝直接通过 `--env production` 输出旧线上版指令。
- **隔离测试库与纯静态项目**：`hybrid` 项目演示版严格查询隔离测试环境并读取 `.env.debug`（仅明确确认的单库/PRIVATE 共享模式复用基础库并显式标注共享库风险；托管隔离模式未就绪或与生产库同源时报错，绝不静默回退生产库）；无 Supabase 环境变量的纯前端/静态项目自动识别为 `static_only`，校验 `content.json` 与 `SKILL.md` 后输出免登录 HTTP GET 专属指令，无需安装 Node.js 或 `superun-cli`。
- **统一自适应指令**：合并旧版技能/连接器二选一，交付统一接入指令（支持 `superun-cli@latest`、`app refresh` 清单同步、项目专属技能名、`whoami --verify`、本地/云端登录及演示版 `-debug` 别名）；`--method` 仅保留为已废弃兼容参数。
- **全托管衔接**：`chat auto-mode status / report / wait` 在托管完成且报告就绪后，通过只读短超时探测在 `delivery.agentFriendly` 返回发布状态与演示版提醒，并在 `nextActions` 附带固定携带 `--status` 的 `USE_AGENT_FRIENDLY` 只读入口（不主动提交业务写请求或自动工具回复）。

在 WorkBuddy 中使用技能方式接入动态项目时，下载命令会先核对固定版本文件的 SHA-256，校验通过后才写入新的 `SKILL.md`。下载或校验失败时停止安装。

展示原文后，继续按“接入当前会话 / 接入到新会话 / 接入其他 AI 应用”三项引导执行。CLI 本身不会安装 `superun-cli`、修改宿主 Skill/MCP 配置或创建会话，后续动作的命令只重新读取指令。普通 `chat state/wait` 保持原有行为；持续跟进 Agent 友好生成或更新时使用 `agent-friendly --status`。

## 发布后的高级设计师

网站发布成功且已公开后，保留原发布结果、正式链接和既有选项，新增「高级设计师：调整页面设计，也可以重新设计方案」。用户只选择该入口时，提示「请告诉我想调整哪些页面、具体想怎么改；也可以重新设计方案。」；已有具体要求时直接提交，不改写或扩充需求。

```bash
superun-ai chat design <sessionId> --message "把用户端首页改成暖色调，保留现有功能"
superun-ai chat design <sessionId> --input ./design.json --file ./reference.png
superun-ai chat design <sessionId> --message "重新设计首页，采用简洁的黑白风格" --no-wait
```

`--input` JSON 只接受 `content` 或 `message`，与 `--message` 互斥。要求必须非空，仅有「高级设计师」或附件不会创建任务。支持 `--file` 和现有等待参数；发送前校验项目已进入研发且当前没有未处理任务或问题，`--no-wait` 也保留此校验。现有项目不要求必须有发布记录才能显式调用此命令。

本命令调用 `glowChat`，使用 `businessParams.business_type=advanced_designer_polish`。它与风格选择阶段同名的高级设计师及「再来一版」是不同功能；即使要求重新设计，也不调用 `chat style append`，不套用其免费额度或费用提示。完成后展示研发预览，用户要求重新上线后才发布到正式网站。普通创作、风格追加和其他既有命令保持原有行为。

## 余额不足与充值后重试

创建请求或对话执行中余额不足时，CLI 返回充值引导：前往 [superun.ai](https://superun.ai) 充值，完成后回复“重试”。用户确认前不自动重试，也不展示继续创作或上线运营菜单。

- 请求直接被拒绝：宿主保留原命令与输入，充值后重新执行原操作；没有失败任务 ID 时不调用任务重试。
- 执行中失败时，运行返回的 `chat retry <sessionId>`。CLI 选择当前主线最新的真实 Agent 消息。它仍处于失败状态时，CLI 检查余额并重试一次。风格方案使用 `chat style retry`。
- 项目所有者余额不足时联系所有者充值；团队余额不足时为对应团队充值；成员月度/总额度不足时联系管理员调整额度，不能用个人充值代替。

```bash
superun-ai chat retry <sessionId>
superun-ai chat retry <sessionId> --no-wait
superun-ai chat retry <sessionId> --timeout 120
```

旧命令可以继续传入 `messageId`，CLI 始终按执行时的主线选择目标。当前任务已完成或仍在运行时，会返回当前状态。默认等待重试结果，加 `--no-wait` 可在请求被接受后返回。

## 风格、插件和发布

交互、风格、插件和发布均归属对话创作，统一使用 `chat interaction`、`chat style`、`chat plugin` 和 `chat publish`，不提供对应顶层入口。

```bash
superun-ai chat style generate <sessionId> --content "生成简洁的品牌风格"
superun-ai chat style list <sessionId>
superun-ai chat style append <sessionId> --anchor <branchAnchor>
superun-ai chat style retry <sessionId> <choiceId>
superun-ai chat style select <sessionId> <choiceId>
superun-ai chat demo <sessionId>
superun-ai chat develop <sessionId>

superun-ai chat plugin list <sessionId>
superun-ai chat plugin status <sessionId> <pluginId>
superun-ai chat plugin enable <sessionId> <pluginId>
superun-ai chat plugin disable <sessionId> <pluginId>

superun-ai chat publish status <sessionId>
superun-ai chat publish start <sessionId> <encryptedId>
superun-ai chat publish visibility <sessionId> public
superun-ai chat publish visibility <sessionId> private
```

首次固定生成 1 个方案，不再支持 `--count` 或问卷 `styleCount`。用户选择“委托高级设计师再设计一版方案”后，通过 `chat style append <sessionId> --anchor <branchAnchor>` 每次基于已有需求追加 1 个，不接受额外要求或参考文件。失败方案使用 `chat style retry <sessionId> <choiceId>` 重试原任务。选择使用查询结果中的 `choiceId`。发布使用查询结果中的 `encryptedId`，按目标版本跟踪部署状态。插件 ID 以 `chat plugin list` 返回值为准。

`superun-ai free-quota` 列出后端返回的全部用户级额度；传入 `sessionId` 时也列出后端返回的该项目级额度。`items` 逐项保留 `quotaKey`、`scope`、`limit`、`used`、`remaining`，并附上人类可读的 `quotaName`、`expectedCharge`（`free` 或 `paid`）和 `expectedFree`。命令只展示后端实际返回的额度项，不补造缺少的额度。展示高级设计师委托选项前，从 `quotaKey: free_round:stage2_designer` 且 `scope: user` 的条目读取预估；若该项缺失，或额度查询失败，明确告知无法判断，不展示免费或付费状态，也不继续高级设计师委托。状态按查询时额度计算，可能在查询后变化；提交后以服务端 `tokenFree` 回执为准。

风格等待会在单个方案成功且预览页面就绪时提前返回进度，整批状态仍为 `RUNNING`。结果的 `styleGeneration.notice` 为实际状态对应的展示文案，`nextActions` 提供采用、追加和重试命令；`choices` 保留同一轮全部方案，不能只展示最新批次。候选通过 `previewUrl` 返回与 Glow 分支预览相同的可交互页面，不返回截图链接，也不等待截图生成。调用方应立即提示该方案及页面链接，再按 `QUERY_STYLES` 继续查询剩余方案，例如“方案 B 已生成，继续等待方案 A”。方案 A/B/C/D 固定对应原始 `index` 0/1/2/3，同一 `choiceId` 只提示一次；已有可用方案时用户可以提前选择；追加生成不会隐藏旧方案。

研发完成后的“查看预览”使用 `development.previewUrl`，返回与 Glow 研发主线一致的稳定地址 `https://id--<sessionId>.<托管域名>`，随主线构建结果更新。研发主线不再查找或等待快照；风格候选和独立演示版本继续使用各自的快照页面。上线运营返回正式发布域名。

### 单端与多端入口

每轮创作/修复完成新增 `development.routing`；发布完成新增 `publish.routing`，覆盖等待发布、异步发布后的状态查询以及部署后的公开操作。原 `development.previewUrl` 和 `publish.publishUrl` 保留。路由读取失败不改变已经完成的业务结果。

创作从项目附件读取 `src/routes.tsx`，其次 `src/App.tsx`；发布按项目 `sessionKey` 读取线上发布文件，不用当前开发文件替代。分组沿用 Glow 的 `handle.side`、`@side` 注释和 JSX 变量名兜底规则，支持任意数量的端。解析器只读取源码文本，不执行项目代码。

`routing` 包含 `status`（ready/fallback/unavailable）、`sourceFile`、`hasMultipleSides`、`defaultSide`、`groups` 和 `warnings`。每组包含 `side`、`label`、`basePath`、`entryPath`、`entryUrl`、`shareUrl` 及 `routes`（名称、路径、可生成的 URL）。默认端取第一组，进入地址取该组第一条路由，分享地址使用 basePath；动态参数路径不虚构参数和链接。

- **单端创作完成**：直接展示该端 entryUrl，命名为“查看预览”，再给“代码审查 / 自动测试 / 安全扫描 / 继续创作 / 上线运营”。
- **多端创作完成**：按原顺序逐端展示全部有名预览链接，引导点击进入；测试和继续创作引导用户说明对应端与功能。
- **单端发布完成**：展示“访问网站”和继续创作引导。
- **多端发布完成**：逐端展示全部有名正式链接，引导进入对应端，再提供继续创作引导。

有 N 个有效端入口就向用户展示 N 项，不能只展示默认端或仅将其余链接留在 JSON。`routes` 保留各端页面明细，不把所有子页面都当独立端。缺少路由元数据时保留原基础链接并说明 warnings，不声称项目只有一个端。发布成功还须核对本次部署记录及公开状态；预览链接、部署成功和正式上线不能互相替代。

用户选择风格后，`chat style select` 默认内部完成演示就绪等待、状态衔接和版本保留，再静默生成并确认研发规划，直接返回开发功能清单。调用方只提示“已采用方案 B，正在整理开发功能清单”，中间不展示演示、研发规划或“确认规划 / 调整功能”入口。清单返回后按原始对话和功能编号展示，提示“请回复要开发的功能编号或具体需求”，等待用户选择后再开发。缺少必要信息、密钥或需要确认数据库变更时仍展示实际问题，等待回答；不自动回答业务问题或选择功能。

自动规划确认仅适用于本次风格选择衔接，并在提交前重新核对当前交互；后续独立的规划调整保留原有确认流程。`--no-wait` 或等待超时返回时，按 `CONTINUE_STYLE_PLANNING` 继续执行 `chat wait`；`chat state` 只读并返回续等指引，不发起确认写请求。旧项目仍可使用 `chat demo` 和 `chat develop`。

查看演示、保留演示版本、进入研发及规划确认都由 CLI 静默完成，调用参数与 Glow 对齐；用户只看到最终研发功能清单及必要的业务问题。`cliPlanAfterStyle` 是 CLI 写入的本次风格选择标记，不是服务端特性开关。网页先推进演示或研发时，后续消息可能不带此标记，CLI 会沿真实 `preMessageId` 追溯本次选择并接续剩余步骤，不重复查看演示、保留版本或进入研发；已确认规划及后续独立流程构成追溯边界。

用户明确回复“上线运营”后，使用 `chat publish status <sessionId> --for-launch` 获取 Glow 发布面板的最新待发布版本，原样展示该版本的 `changeLog`，再按返回的命令直接发布，无需二次确认。发布中的版本只跟踪进度；部署后尚未公开的站点继续执行上线动作，完成后返回正式链接。`status` 可能记录云活动并将超时发布更新为失败，不能称为零副作用只读；普通状态查询不会自动获得发布授权。

`chat publish start --indexing allow|deny` 控制搜索引擎索引，不限制用户访问；站点上下线使用 `chat publish visibility`。若服务端要求确认云服务费用，了解费用后可显式传入 `--acknowledge-cloud-fee`。

## 文本输入与附件

`chat create/send/test/review` 支持重复使用 `--file <path>` 上传本地文件。文本仍通过互斥的 `--message <text>` 或 `--input <file>` / `--input -` 传入；JSON 只包含 `content` 或 `message`，不接受 `attachments`、内联文件内容或附件 URL。`--input` 读取的是请求 JSON，不会将该 JSON 文件上传；要上传文件必须显式使用 `--file`。create/send 也支持仅传文件。

```bash
superun-ai chat create --message "根据附件制作聊天消息总结应用" --file ./feishu-group-digest.md
superun-ai chat send <sessionId> --input ./request.json --file ./design.png --file ./requirements.pdf
```

CLI 每次上传前读取 Glow 同源的服务端格式和大小限制。当前主站配置如下，实际限制以当前连接环境返回为准：

| 文件类别 | 支持扩展名 | 当前单文件上限 |
| --- | --- | --- |
| 图片 | png、jpg、jpeg、webp、gif | 20MB，超限时按 Glow 流程尝试压缩 |
| 文本及代码 | txt、md、svg、js、ts、jsx、tsx、py、java、cpp、c、h、cs、php、rb、go、rs、swift、html、css、scss、less、json、xml、yaml、yml | 5MB |
| 文档 | pdf、docx | 50MB |
| 表格 | xlsx、xls；csv | Excel 30MB，CSV 5MB |
| 视频 | mp4、mov、webm、avi、wmv、flv、mkv | 15MB，必须能读取时长且不超过 5 分钟（含 2 秒容差） |
| 音频及压缩包 | mp3、wav、ogg、flac、m4a、aac、zip、rar | 15MB |

每条消息最多 10 个文件，其中 PDF 最多 5 个；图片宽高、总像素、PDF 页数和 Word 图片数按同源规则校验。当前主站图片单边不超过 29900 像素，总像素不超过 24999999，PDF 页数和 Word 图片数上限为 800。格式配置不可用、文件不合法、审核失败或预处理失败时整条消息停止，不静默丢弃附件。

所有文件（包括很小的 Markdown/TXT）都先上传、审核，再按 Glow 的 `name/url/mediaType/meta` 结构发送；PDF、Word、Excel/CSV 按同源服务预处理，保留解析元数据。不会把文件正文或 Base64 放入附件 `content`。上传过程写入 stderr，只有全部附件就绪后才发出一次创作消息；`--no-wait` 也会完成上传、审核和预处理。图片尺寸和视频时长由随包依赖在本机读取，无需安装 FFmpeg。不要上传 `.env` 或 CLI 凭据等敏感文件。

`session get --include-attachments` 返回可见附件清单；`chat state --include-file <name>` 读取指定可见附件正文。系统文件和密钥配置文件不会作为结果附件返回。

## WorkBuddy 全托管接入

新专家团使用 `chat create --auto-mode --no-wait` 直接创建全托管，按当前服务端资格与运行时处理。该参数与演示、跳过问卷和高级设计师创建参数互斥；不加参数的原创建流程保持原样。

创建成功后，接入 Agent 展示一次 `entryNotice.progressGuide.message`，并链接 `entryNotice.progressGuide.url`，引导用户前往 superun.ai 查看制作进度。`chat auto-mode wait` 在制作中按整次托管的累计时间，每五分钟输出既有 `task_reminder` 事件；提醒计时与序号保存在 `cursor.reminder`，使用完整结果文件 `--cursor` 接续不会重新计时。相同提醒 ID 只展示一次，进度没有变化也要展示新的提醒；恢复观察只发送当前应到的提醒，不连续补发错过的时间段。暂停、制作结束及退出后不再发送制作中提醒，普通命令的单进程提醒保持原规则。

`chat auto-mode status/wait/report/history` 只读已有任务；等待返回本次对话、实际进度、运行标识及游标。本地等待窗口结束不重复创建，下一次使用 `wait --cursor <原stdout.json>` 继续同一项目，避免重复展示旧回复。完整历程使用本次回执的运行标识与起止时间。

全托管期间，CLI 可查看状态、历程、报告、发布状态和解锁报价。发送咨询、修改项目、停止或重试任务，以及购买解锁，请到项目详情页操作。解锁或退出后，可继续用 CLI 创作。

## 输出与错误

消息观察结果新增 `executionActivity`，保存主、子 Agent 的安全执行过程及工具记录。过程小字和本组工具次数通过既有 stderr `conversation_message.data.messages` 输出，继续使用 `{id, role, text}`；同一过程分组保持相同 ID，正文或次数变化时更新，未变化时不重复输出。原专家团按原消息事件消费，无需读取新字段。普通等待、全托管、App 咨询及 `chat state` 观察沿用原入口；过程正文同步进入 stdout 的 `data.messages`，保留原业务消息的相对顺序，不改变功能步骤、最终回复、完成统计或结束判断。`executionActivity.complete` 仅表示过程读取完整性。全托管续等沿原游标；普通命令跨进程再次输出的同 ID 快照由宿主按既有规则更新。实际宿主展示仍需分别验收。

业务命令在 stdout 输出一条 JSON，诊断和更新进度写入 stderr。

```json
{
  "schemaVersion": "1",
  "ok": true,
  "data": {
    "state": "RUNNING",
    "sessionId": "session_id",
    "messages": [],
    "progress": [],
    "interactions": []
  }
}
```

| 退出码 | 含义 |
|---|---|
| 0 | 查询成功、请求已接受、仍在运行、需要输入或任务完成 |
| 2 | 参数或输入格式错误 |
| 3 | PAT 缺失、无效或访问被拒绝 |
| 4 | 版本检查或更新失败 |
| 5 | 业务失败、交互过期/歧义或写请求结果不确定 |
| 6 | 当前版本不支持所需交互 |
| 7 | 附件等辅助操作等待超时 |
| 8 | 网络或响应协议错误 |
| 9 | 本地状态权限、读写、锁竞争或残留恢复错误 |
| 130 | 本地命令被中断 |

`OUTCOME_UNKNOWN` 表示请求可能已被接受，不能直接重试写操作。先使用返回的会话 ID 查询状态；创建请求若未取得会话 ID，应查询项目列表确认。

## 更新

CLI 每次执行业务命令前都查询 npm `latest`。仅当 npm `latest` 高于本地版本时，使用当前 Node 运行 npm，在独立的新目录安装目标版本；核对包版本并实际启动离线 `version` 验证模块与依赖后，原子切换默认入口，再继续原业务命令。后续调用及离线 `version` 都使用已切换的版本。普通终端、WorkBuddy 的 Node 环境以及不同 CLI 安装各自维护入口，用户无需判断目录或手动升级。版本查询、安装或验证失败时停止业务，不回退旧版本继续请求；已有安装与入口保留。帮助、`version` 和 `auth logout` 可离线使用。

自动更新保留原 npm 安装作为稳定启动入口，新版本存放于 `~/.cache/superun-ai-cli/installations/` 下按安装来源和 Node 环境隔离的目录，通过小型入口记录切换实际执行版本，不原地覆盖全局包。每次安装使用独立目录，并发安装互不覆盖；不创建更新锁，不在业务命令中删除旧版本、失败安装目录或切换残留，避免 npm 清理旧包触发宿主的批量删除确认。历史版本会占用磁盘，本版不自动清理。CLI 不绕过宿主权限保护，其他文件写入或网络权限仍受宿主管理。

公开包的版本预检与安装使用无登录凭证的 npm 配置，不读取用户、全局或项目的 npmrc。更新子进程仅接收运行和网络所需的环境变量，不继承 npm Token、superun PAT、其他业务凭证或 `NODE_OPTIONS`，也不弹出 CLI 自己的 npm 登录步骤。环境变量中的代理、CA/证书与缓存配置继续生效；只写在 npmrc 中的配置不用于自动更新。官方 Registry 不可用时，可回退到 `npm_config_registry` / `NPM_CONFIG_REGISTRY` 环境变量指定的无凭证镜像地址，安装沿用查询成功的源。恢复过程不输出 npm 原始日志或凭据；失败只返回原因码，不关闭证书校验、不绕过宿主权限保护。AI 安装助手的首次安装与旧版升级也按 [安装指南](INSTALL.md) 使用无凭证环境，避免旧入口在加载新版之前读取 npm 凭证。

可以执行 `superun-ai update` 主动同步 npm `latest`。更高的本地版本继续运行。源码安装也遵循相同的版本校验；修改源码后需要重新构建，如果全局命令不是链接到该目录，再执行 `npm install -g .`。

```bash
superun-ai version
superun-ai update
```

## 卸载

先清除本地 PAT，成功后再卸载程序：

```bash
superun-ai auth logout && npm uninstall -g superun-ai-cli
```

`npm uninstall` 不会自动执行 `logout`。如果设置过 `SUPERUN_PAT`，还需在当前终端执行 `unset SUPERUN_PAT`，并从设置它的 Shell 配置或运行环境中移除。`logout` 不会注销浏览器登录，也不会撤销服务端 PAT。

## 主线版本变更分析

`superun-ai session diff <sessionId> <oldReplyMessageId> <newReplyMessageId> [--include-diff]`

每次选择一个明确作品，再从其 `session history` 选旧、新两个messageId（不是encryptedId）。CLI先确认项目与服务端编辑权限，两端必须在同作品主线历史且旧端时间早于新端。只读查询，不恢复或写入版本；无需为了历史查询推进研发。

返回文件新增/修改/删除与增删行统计；按需加 `--include-diff` 获取每文件最多12000字符的差异，最多200个文件，截断明确标记。新侧会叠加当前用户同轮未提交暂存，`basis=SNAPSHOT_WITH_CURRENT_USER_STAGING`；并非纯冻结快照。查询前后版本或暂存元数据变化将拒绝交付。底层缺失内容可能按空文件处理，`sourceCompleteness=UNVERIFIED`，不能从零差异保证源文件完全相同。不输出完整源文件、内部附件或认证信息。

### 独立代码审查的前置条件

`chat review` 及 `chat send --review-followup` 在写前核对同一作品、服务端编辑权限、物理主线与本轮阶段、正常闲置及无真实必答/后台任务。提交固定使用mode=6、previewVersionId=0的常规主线，不用上一条消息的mode拒绝合法新操作；演示阶段可审已有代码，v6研发规划未批准时停止。未知阶段、咨询/规划、较新用户消息或主线被替换时不提交，不自动推进研发。该协议发现问题后会修复，不提供强制只读模式；必须等实际审查/修复报告，消息结束并不表示审查通过。

### 独立自动测试的前置条件

`chat test`及`chat send --test-followup`与代码审查使用同一编辑权限、物理主线、真实阶段和任务门禁，并在提交前复核来源。一次验证一个明确流程；测试会跟进确认缺陷的修复，基础设施错误和不可测项不能冒充产品问题或通过。COMPLETED必须结合当前autoTest报告解释。没有明确身份准备授权时不创建临时账号或修改认证；演示结果不等于生产业务通过。

### 独立应用发布：准备与当前主线部署

```bash
superun-ai chat publish prepare <sessionId>
superun-ai chat publish deploy <sessionId> <encryptedId> --source-message-id <sourceMessageId> --quote-id <quoteId> --acknowledge-cloud-fee --no-wait
superun-ai chat publish status <sessionId> --version-id <encryptedId>
```

`prepare`先核对唯一作品的服务端编辑权限、物理主线、研发阶段、架构批准及空闲条件，再读取当前待发布记录与费用；返回的READY表示已准备回执，不表示用户已授权或发布完成。`deploy`只接受本次待发布记录，两项锚点必填；写前重查，主线/记录/费用变化均停止。当前后端始终构建最近完成主线，历史日志ID不提供历史源码发布；新Skill禁止用兼容start入口代替严格deploy。部署固定准备回执的当前区域，不静默切换机房。

接口费用汇总以分为单位，100 分 = 1 算力值。只按服务端日汇总和 30 天汇总报价；用户侧使用 fee.display，以算力值统一展示每日和 30 天预估费用，零值照常显示。存在非零估算时，用户明确确认当前目标和估算后才传费用确认旗标；同一次估算已有明确授权不重复询问。源码检查、准备回执、提交、部署成功、站点公开及HTTP可访问分别验收。

公开站点前重核当前主线/权限/任务，支持`visibility --source-message-id`固定本次来源，写后读回实际publicStatus；下线保留服务端权限检查，不要求先完成研发。搜索索引不等于访问权限，公开会按平台现行行为启用主页巡检。当前后端部署成功会自动公开站点，接口不支持全程保持未公开；prepare会披露visibilityEffect。未公开目标需独立的公开许可和`--acknowledge-site-publication`，费用确认不能替代；要求保持未公开时停止部署，不能先部署再下线冒充满足约束。不自动开启AI接入。

### 独立安全扫描与已有结果查询

`chat security <sessionId> --list-checks`只查询目录，`--status [--review-id <id>]`只查询当前/指定扫描快照，不会启动扫描。新启动需本次明确项目、编辑权限、当前研发主线/已批准架构、正常空闲及无未合并暂存；写前复核来源。仅available和selectable都明确true的项可选，未知不默认可用；未指定范围使用当前明确可用项。已有活动记录复用同ID，指定范围冲突不另开或取消。重试报告仅用户明确要求并满足同ID报告失败条件，不重新扫描/修复。最终须真实成功报告，任务/检查结束不代表无风险，取消/失效/缺报告保留实际状态。

`version` JSON 的 `capabilities` 是客户端实现契约声明。独立审查/测试/发布/安全包在准备脚本返回 READY 前核对所需声明；同名命令存在或版本号更高都不能替代。声明仅表示客户端实现相应门禁，具体作品每次仍须实时校验权限、主线和阶段。
