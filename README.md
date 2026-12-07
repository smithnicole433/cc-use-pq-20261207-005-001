# 转诊检测报告安全交换台

两个机构各自运行一套交换台，通过签名密封件和签名回执传递已签发报告。转诊操作员只在本地登记对端机构、公钥及收发许可。发送方可以取出待寄密文，接收方核验受众、来源、许可、病例范围和报告修订链后决定收取、暂存或拒绝。外部传送由宿主或操作员负责，交换台不发起网络请求。演示使用合成病例及临时密钥。

## 运行及组织

项目使用 Node.js 22.23.4、内置 SQLite 和密码模块，依赖锁文件为空依赖。

    npm test
    npm run build
    npm run demo
    node bin/desk.js --help

演示启动两个独立 SQLite 账本，补充报告先抵达时接收方签发暂存回执；重开账本后接收前序，再重审补充报告并签发正式回执。发送侧核对回执后才标记送达。演示同时验证原密文重复来件及两端的审计一致性。演示第二阶段在密封件已经取出后办理在途撤回：原始件已正式采用、修订件仍待重审、另一份送件从未送达，撤回答复逐件区分 APPLIED、NOT_APPLIED 与 NOT_RECEIVED，并在两端重开账本后保持可核验。

`desk/clinic.js` 导出 `ExchangeDesk`，以数据库路径、机构身份对象和可选毫秒时钟初始化。调用是同步的，宿主应在完成操作后调用 close。命令行可为每一机构生成单独的私有身份文件。identity-new 只向标准输出返回公开机构卡，私有文件以 0600 创建，已有文件不覆盖。正常操作用 --db 与 --identity 指定文件，JSON 请求可用文件路径或短横线读标准输入。Unix 系统上，命令行要求数据库所在目录及私有文件仅限本用户访问。

宿主或操作员必须使用另经核验的渠道交换公钥卡，并确保操作人已经过机构内部授权。库调用者负责为私钥、数据库及 SQLite 附属文件实施访问权限。两端原始报告存放在本地账本中，传输密封并不提供本地磁盘加密。文件至少包含送、收机构标识、送件标识、时间及密文长度等通信元数据。演示和测试的报告类别与内容均为合成示例。

## 许可、签发与送件

标识以 ASCII 字母或数字开始，最多 80 字符，可含字母、数字、点、下划线、连字符。时间为整数 Unix 毫秒。一次成功变更包含业务数据及其审计记录。

| 操作 | 输入和业务结果 |
|---|---|
| card、peer-add、peers | 获取本机构公钥卡，登记或查看对端。卡字段 institution、signPublic、boxPublic，分别为机构标识及两把公钥的规范 Base64 DER SPKI。重复登记同一卡可重试，异钥不能覆盖。 |
| grant-add | id、direction（in 或 out）、peer、referral、subject、purpose（consultation 或 continuity）、starts、ends、allowance（1–100）。两侧分别登记彼此机构以及一致的业务标识和用途。时间区间含起点、不含终点，最长 90 天。许可编号在同一方向内唯一。 |
| issue | report、referral、subject、expectedVersion、content。首次 expectedVersion 为 0，修订必须提供当前版本。content 含 kind（synthetic-lab-summary）、summary，以及可选 note。签发记录包含其完整规范摘要以及前序摘要。病例及转诊不能随修订换绑。 |
| prepare | grantId、report、version、ttlMs。检查发送授权后为一个版本创建限定有效期的密封件，消耗一次许可额度。相同许可及报告版本重复准备返回原送件身份，期限也保持原值。 |
| offer | message。返回原密封件并记录取件次数。同一在途件重试不生成新密文。成功取出不表示对端收到；终态、撤回、暂停或到期时不返回密文。 |
| grant-withdraw | id、direction、reason。仅停止本地适用的后续授权。发送侧登记撤回及停发在一个事务中完成。 |
| recall-open | peer、grantId、reason，可选 id 与 messages。发送机构在本地停发的同时，就已取出在途的送件提出可核验撤回；messages 缺省覆盖该许可下全部送件。返回签名撤回通知，重复标识与清单幂等。 |
| recall-receive | 撤回通知对象。接收机构核对签名方、本地许可范围及逐件原送件后登记阻断目标并签发签名撤回答复，重复通知返回原答复。 |
| recall-confirm | peer、response。发送机构核验撤回答复签名、清单范围与逐件回执，吸收随附回执并固化逐件办理结果；同一答复幂等。 |
| recall-status | peer、message。区分 PENDING（本地已停发、对端结果待确认）、APPLIED（先前已应用）、NOT_APPLIED（对端未应用）与 NOT_RECEIVED（对端从未收到，无撤回记录时同此状态）。 |
| withdrawals、withdrawal-detail | 按方向或对端列出撤回摘要，或按 peer 与 id 查看通知、答复及逐件处置。 |
| peer-disable | institution、reason。停用对端并停止尚未完结的本地送件；对端记录保留以核验历史回执。 |

发送方停发只约束本地继续取件，已在外传输中的包仍可能依接收端自身许可办理，因此随后可登记核验成功的业务回执，同时保留本地停发原因。接收方已正式收取的报告继续保留原回执和版本历史。两端的额度各自独立，接收侧仅在正式采用新的版本时扣减。

## 在途撤回与处置核验

本地 `grant-withdraw` 只能说明本机构停止继续发出，不能代表对端如何处置已经取出的密封件。两端可独立办理的在途撤回在此之上提供可核验的跨机构结果，撤回只能由持有原披露（out）许可的机构提出。

撤回通知使用协议 `referral-withdrawal/1`，正文含 id、from、to、grantId、referral、subject、purpose、reason、messages 与 time，由发送机构签名。撤回答复使用协议 `referral-withdrawal-receipt/1`，按同一 messages 清单逐件给出 message、disposition、reason 及已办理来件的原回执，由接收机构签名。两份材料均走宿主或操作员的外部渠道，交换台不发起网络请求。

接收机构 `recall-receive` 时先验证签名与机构路由，再核对本地 in 许可的转诊、病例令牌和用途，并逐件确认送件身份。重复、重叠或乱序送达的撤回不能扩大范围：同一送件在一个对端下只能纳入一份撤回，同标识不同清单或同送件并入第二份撤回都会得到 `WITHDRAWAL_CONFLICT`，完全重复的通知则幂等返回原答复。逐件处置只有三种结果：`APPLIED`（该来件已正式采用，原件与原回执保留，答复明确告知先前已应用）、`NOT_APPLIED`（来件曾到达但未正式采用；待重审件立即以 `WITHDRAWN` 终局关闭并清除保留密文，即使其前序随后补齐也不得再进入可用报告）、`NOT_RECEIVED`（对端没有该来件记录）。

撤回目标登记后，该送件的任何后续重送、重试或到期重审都只能得到 `WITHDRAWN` 终局，不能再被采用；其他转诊或其他许可下的正常来件与回签不受影响。发送机构在 `recall-confirm` 核验答复签名、清单覆盖范围与逐件回执摘要后吸收随附回执，处置状态必须与回执真实办理结果双向一致，任一方翻转都会被 `WITHDRAWAL_CONFLICT` 拦截。尚未收到医院处置证据时，`recall-status` 只返回 `PENDING`，运维只能据此说明本地已停止发出、对端结果待确认。同一送件的正式应用回执比撤回答复更晚抵达时，两端按真实办理结果继续处理；两端关闭重开各自账本后，通知与答复均可重放并保持原结论。`verify` 额外核对撤回通知与答复的签名、清单、逐件处置、阻断目标及其与送件、正式采用记录的一致性。

## 签名密封、接收与回执

JSON 由 exchange/wire.js 规范化，对象键按 UTF-16 字典序，数组保留顺序，标量按 Node JSON 编码。密封件版本 referral-envelope/1，外部含 header、ciphertext、tag、signature。header 含 from、to、message、issued、expires、ephemeral、nonce。临时 X25519 密钥和收件机构 X25519 公钥建立共享秘密，HKDF-SHA256 派生 AES-256-GCM 密钥，头部作为附加认证数据；发送机构以 Ed25519 签名覆盖协议标识和完整头部、密文、认证标签。协议正文包含 grantId、purpose、report；密文上限 64 KiB。签名不符或未登记者产生错误，未核验的正文不成为业务记录。密封件最长七天，到期不再应用。

receive 直接接收密封件对象。接收方使用本地许可办实际收取。前序缺失、许可尚未登记或尚未生效、报文时间前移超过五分钟时保留待重审密文并签发 DEFERRED。接收方为每对端保留至多 1000 个待重审件，第 1001 个没有待重审空间的报文得到明确拒绝。范围不符、到期、许可撤回、超额、报告冲突或对端停用有明确终局。相同发端和送件标识绑定相同密封件；改写报文不能覆写已登记收件。一份已经办理完的相同来件返回原回执。其他许可下重新寄送完全相同的已收报告得到 ALREADY_CURRENT。

retry 以 peer 和 message 重审待处理密文。必须重新判断本地许可、时间和修订依赖。缺少前序时不会越过前序提升当前报告。expire 可按 peer 和 limit 分批处理到期记录，分别返回本地停发标识和应交还对端的已签回执。

回执格式 referral-receipt/1，包含 body 与 signature。body 字段为 from、to、message、packetHash、outcome、reason 和 time，签名覆盖协议和正文。outcome 为 APPLIED、ALREADY_CURRENT、DEFERRED 或 REJECTED。ack 接收回执对象并校验签名、身份、送件摘要和是否确有取件记录。暂存回执可被正式回执接替，原终局不可改写；重复回执返回原结果，较旧的暂存回执也不能将终局退回。

## 查询与校验

- outgoing 与 incoming 可按 peer 查询，可对送件筛 state 或对收件筛 deferred，limit 默认 100。
- outgoing-detail 按 message、incoming-detail 按 peer 与 message 返回状态及目前的已签回执。
- report 按 peer、report 查询已正式收取的当前版本，可指定 version 核查历史。timeline 按 referral 查询签发版本列表，添加 peer 后查看该对端的本地接收历史。
- referral 以 referral 和 peer 给出该转诊与对端相关的许可、当前报告摘要与发送状态，视图只含必要的办理索引及状态。
- audit 支持 after 和 limit 分页。verify 核对审计链、SQLite 引用、送件签名、待重审密封件、回执、报告修订链、许可额度以及在途撤回的通知、答复签名与逐件处置。
- SQLite 使用 WAL、外键与同步提交。写事务获取写锁并验证本地办理时钟不倒退。独立单位的数据库绑定既定公钥卡。对历史数据的验证依赖本地可信存储和受保护的备份，摘要链用于查出损坏和可核查的不一致。
