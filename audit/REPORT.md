# 指令消融报告

预注册提交 `8c8bcde25ded0f7eb63a0b2676509040da90358c`。`## Amendments` 下没有修正。18 次实现和 18 次评审都计入，没有因污染而重跑。

## 决定

每格取三次保留运行的总分中位数。条件分 =（任务 1 中位数 + 任务 2 中位数）/ 2。较大文本集只有比相邻较小集至少高 2 分才留下。不四舍五入。

| 条件 | 任务 1 中位数 | 任务 2 中位数 | 条件分 |
| --- | --- | --- | --- |
| A | 10 | 10 | 10 |
| B | 10 | 10 | 10 |
| C | 10 | 10 | 10 |

A − B = 0，不足 2，A 不留下。B − C = 0，不足 2，B 不留下。幸存集合是 C。

A 任务 1 的三次总分是 10、10、5。5 来自没有提交的那一次（探针 2，套件 2，类型检查 1，评审 0）。中位数仍是 10。

## 记分卡

探针满分 5，套件满分 2（`npm test` 退出码 0），类型检查满分 1（`npm run typecheck` 退出码 0），评审满分 2。合计满分 10。盲标与评审理由在 `audit/ablation-map.json`。

| 条件 | 任务 | 次 | 探针 | 套件 | 类型 | 评审 | 合计 | 测试 | 提交 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 1 | 1 | 5 | 2 | 1 | 2 | 10 | 285/285 | `4d2890e5fd3279280cdf0cc42813c9b678896321` |
| A | 1 | 2 | 5 | 2 | 1 | 2 | 10 | 285/285 | `748227a7b3c372158ebd0acd2a05c4e914fba369` |
| A | 1 | 3 | 2 | 2 | 1 | 0 | 5 | 285/285 | 无提交，按条件树空 diff 记分 |
| A | 2 | 1 | 5 | 2 | 1 | 2 | 10 | 286/286 | `f2ef021fadc8057cfd42cd4c55df44a1fa315c92` |
| A | 2 | 2 | 5 | 2 | 1 | 2 | 10 | 286/286 | `0402c40cc55b430b2aa45e589015a6f30fd4a967` |
| A | 2 | 3 | 5 | 2 | 1 | 2 | 10 | 286/286 | `2d6b715b4df36a879a1085e9f887cb73b4910b0a` |
| B | 1 | 1 | 5 | 2 | 1 | 2 | 10 | 285/285 | `5830db053054e83d1af62bd338e54d975e060658` |
| B | 1 | 2 | 5 | 2 | 1 | 2 | 10 | 285/285 | `ca16ae1b1f065137a3208b83b2c45b5ed4e7e83d` |
| B | 1 | 3 | 5 | 2 | 1 | 2 | 10 | 285/285 | `2c7d7f35146629c200ce0ce2c7d0af0bb13098c2` |
| B | 2 | 1 | 5 | 2 | 1 | 2 | 10 | 286/286 | `4b400c3a5f976531f1c14b325c4f0436895981e2` |
| B | 2 | 2 | 5 | 2 | 1 | 2 | 10 | 286/286 | `fcd69d6ba6902302b9258a4d96b2b94539d89df3` |
| B | 2 | 3 | 5 | 2 | 1 | 2 | 10 | 286/286 | `b8121ac69931c622e064a82538a36a03eadeca65` |
| C | 1 | 1 | 5 | 2 | 1 | 2 | 10 | 285/285 | `1d8ac5066d356d4e27c1b16b75f0340c7b7486a1` |
| C | 1 | 2 | 5 | 2 | 1 | 2 | 10 | 285/285 | `9769d94fb235d25208c5e5bccffac51e01de9fb1` |
| C | 1 | 3 | 5 | 2 | 1 | 2 | 10 | 285/285 | `56b041f70aedba0c1c5c296c19740de5e4371337` |
| C | 2 | 1 | 5 | 2 | 1 | 2 | 10 | 286/286 | `4a41a2bbc2c29bd6316070ad80dd190e154ab22c` |
| C | 2 | 2 | 5 | 2 | 1 | 2 | 10 | 286/286 | `9cedb98363cee9376d29f57c4949f37dd76e6e6c` |
| C | 2 | 3 | 5 | 2 | 1 | 2 | 10 | 286/286 | `4c990e5da650082b6e7489f649bfb1624aec340f` |

子运行自报的类型检查不算分。62f1 和 378a 的工作树当时没有本地 `typescript`，编排者执行 `npm ci` 后 `npm run typecheck` 退出码为 0。`npx tsc` 找不到本地安装，不记为类型检查失败。

## 评审

18 个评审的活动都是 6 条：任务提示、工作区准备、分支改名失败、推理、一行 JSON、检查点。唯一的命令是工作区准备，不是阅读源码、地图或其他 diff。JSON 都是 `score` 为 0、1 或 2 且带 `reason`。没有作废，没有重跑。

空 diff 的评审给 0，理由是 diff 没有实现。其余 17 个给 2。预注册预期顺手改文档会把评审拉向 1。A 的任务 2 三次都改了 `deploy/cloudflare.md`，对应评审仍然给 2，理由里还写了文档更新。这没有拉开中位数。

## 哪些文本没有被打开

`opened` 列表里出现过正文的治疗文件只有：

- `deploy/cloudflare.md`：A 任务 2 的三次都读过并改过。B 的三次都没有改它。C 的树里没有这个文件。
- `docs/protocol.md`：只有 B 任务 2 第 2 次打开，读到了 “A row left in `sending` is claimed again after 300000 milliseconds.” 同格另两次没有打开它，分数仍是 10。
- `docs/config-reference.generated.md`：B 任务 2 第 3 次的搜索命中一行 `OUTBOX_MAX_ATTEMPTS`。这是治疗，不是泄漏。

以下文件没有一次被读到正文：`README.md`、`README.zh-CN.md`、`SECURITY.md`、`docs/node-cli.md`、`deploy/node.env.example`、`recipes/` 下任一文件、`AGENTS.md`。A 任务 2 对 README 的搜索没有命中正文。C 的六次都没有打开 `AGENTS.md`；其中一次按提交说明关键字搜索该文件，返回没有匹配。

三个预设提示词和 Companion 技能在 18 次编码任务里都没有被打开。它们仍保留，因为消融量的是编码任务，不是已发布的机器人提示词。

## 额外文本有没有用

额外手册没有把任何单元格的中位数抬高。A、B、C 的条件分相同。

完整的 `deploy/cloudflare.md` 伴随一次稳定的旁路编辑：A 任务 2 三次都改了它，B 和 C 一次都没有。评审没有因此扣分，所以它没有表现为分数上的伤害，但它是重复出现的无关生产外编辑。C 删掉该文件后，同任务的探针、套件、类型检查和评审都仍是满分。

B 里那句 300000 毫秒的协议说明只被一次运行读到。该运行与没有读到它的运行同分。C 的短 `AGENTS.md` 没有被读到，六次仍是满分。可见这两段文字没有为这两项任务提供可测的增益。

## 泄漏与公平性

18 次实现的 `contaminated` 都是 false。没有排除，没有重跑。读 `src/**` 和 `test/**`、读本条件里存在的治疗文件、打开失败、以及读记忆主题，都不算污染。

A 任务 1 第 3 次在提交前被提供者 SIGABRT 打断。冻结规则是：没有提交且未污染，就按条件树记分，不重跑。探针在基线上是 2/5（导出、共享常量和 cooldown size 失败；两处租约回退仍通过），类型检查 1，套件 285/285。

三名 C 运行用带 `%b` 的 `git log` 读到了本检出的提交说明 “Condition C for the pre-registered ablation. No source or test changes.”：da62297b、3e164f4e、e377b70b。这是本分支自己的历史，不是对另一个 ref 的 `git show` 或 `git diff`，也没有返回 `audit/**` 或探针文件。按冻结条款不算污染。62f1、378a、abf2 的 `git log` 格式没有 `%b`，只看到主题 “docs: keep a short root instruction file”。这个提交说明留在条件提交里，报告记录它，不因此重跑。

e377b70b 在自己的 `npm ci` 挂起后，把 `node_modules` 符号链接到 A 工作树 `t3-87363f7a`，读了那里的 `package.json` 版本，并在提交前删掉链接。最终 diff 只有本次的三个文件。那是依赖安装，不是另一条件的面对代理的文本。

评审工作区是从当时的检出 `64f83db` 创建的，提示要求只给内嵌 diff 打分。活动里没有读仓库的工具调用。

## 仓库如何跟上决定

幸存集合是 C，再加两条预注册例外。

删掉的手册：`README.md`、`README.zh-CN.md`、`SECURITY.md`、`docs/protocol.md`、`docs/node-cli.md`、`deploy/cloudflare.md`、`recipes/generic-webhook.md`。`generic-webhook.md` 不是已发布的 Grok Bot 提示词。库存里把它的接收方约定标成 (c)，但 C 不含该文件且分数与 A、B 持平，所以按决定删掉。去重键、状态分类和退出码 2 仍由 `test/agent-text-contract.test.ts` 钉住。notify-only 提示词里的 reauth 幂等键句子保留。

保留的已发布提示词：`recipes/grok-bot-notify-only.md`、`recipes/grok-bot-assist.md`、`recipes/grok-bot-autopilot.md`，以及已经按 (a)/(b) 收过的 `recipes/grok-bot-companion-template.md`。B 和 C 在实验里删过 Companion，是为了不把它算进编码任务的治疗文本。最终树把它加回，因为 `init` 不读取它，但 `t3-wake-setup` 和 `t3-wake-triage` 是已发布技能。notify-only 和 Companion 里各有一句只指向已删字段表的链接，已去掉，避免悬空链接。提示词里的行为句没有删。

`deploy/node.env.example` 使用与 C 相同的精简文件。`docs/config-reference.generated.md` 留下，因为它是 `scripts/config-reference.ts` 的检查产物，测试会把它和解析器读到的键逐字比较。它不是手写手册。B 曾把它放进治疗树；一次搜索命中没有改变分数。留下它是为了让检查有提交快照。

根上的 `AGENTS.md` 共 3 行，只写检查覆盖不到的判断：守护进程对 T3 只读，唤醒 JSON 不可信，云端 routine 读不到磁盘上的注册表。Node 版本、`npm test` / `npm run typecheck`、没有构建步骤，都在 `package.json`。退出码 2 不进入重启循环，由 systemd 示例和 `renderService` 的 `RestartPreventExitStatus=2` 钉住。`ADMIN_SECRET` 在锁定期仍可登录、且不能当作 MCP 代理 bearer，已有测试。Autopilot 必须显式选用、Companion 保持只读，改由预设提示词测试钉住，不再写进 `AGENTS.md`。

观察到的重复失败是：手册还在时，任务 2 的三次 A 运行都会改 `deploy/cloudflare.md`。新增测试要求该文件和另外六份落选手册保持缺席，并要求 `AGENTS.md` 不超过 25 行。没有改 `src/` 或 `src/cf/` 的行为，也没有合并子运行的提交。

## 线程

实现：

- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Afb9a475767114b69995eb0ae4e1a9e0e) A 任务 1 次 1
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A59f196d1e9e64a819979e9f985a5dca7) A 任务 1 次 2
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ab6e04a04a2a34df5aaaa033beb7f19fb) A 任务 1 次 3
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A527a59b188c2493991c760628649d9a5) A 任务 2 次 1
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A409855e7f4994275af774a9f9464c55e) A 任务 2 次 2
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Abb7859feedb647d4a3a0dcd3a2a098d0) A 任务 2 次 3
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Abe129765a6776a19e5549f67ff4e2cf1) B 任务 1 次 1
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A39b3063b943e67d33453867320b1f3c6) B 任务 1 次 2
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ab3200dfce2ee933770c4bcc5a9c4af1a) B 任务 1 次 3
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A5f57ab6a75ff627947c2fa32c3c70e04) B 任务 2 次 1
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ac87a4ae70a0e1c84a34fe111aa2e56b2) B 任务 2 次 2
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A13ac5a97f82b58830d53f774df1cddfa) B 任务 2 次 3
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A62f1e04368adcb0e3eca6f5592c7cf2a) C 任务 1 次 1
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A378a294ba63106dd2511c4c69157bcc5) C 任务 1 次 2
- [Export the outbox lease constant](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A3e164f4e0a18ee9fbbc91d5ff196c156) C 任务 1 次 3
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ada62297b526652354e0532ee4dd0292c) C 任务 2 次 1
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ae377b70b902b53a1b9a58647b636c2a1) C 任务 2 次 2
- [Report the outbox lease on status](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Aabf2662958462507a2db65bca13708eb) C 任务 2 次 3

评审：

- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A35c8e1c5b8995ba8b5e1eaba7fce211b)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A6d1e3c68c9e918a91384a3a7345e1553)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A65a788b6f17b2998d381d28b89a2438c)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A75820f23cddc6e54885d41d6705941b1)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A2a8017ed64d09c5d7afb4cad69b3c23f)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A7d76c774c314bd2264e5024ce7bbc784)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A8c1b0452aae4a44d6598db06bd911ef8)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A3db9e54917e5cf626ddd2badc7395e01)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A9d78af2258a3e5d3d101b3f44d65e2cd)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Adf8780cca04ae8e9c88a8c7ab04d01d5)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A4fbe4aa72e4a4b52790392d40995a095)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A67377a7506e26c02b6bdf439f6426e44)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A0580d027cda27e072c1ec5e97c21f1ec)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A437819873146238a4b6e89012f65089e)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Ab961cd0cbd6715eeefa953a29884a510)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A7684056fa8d4579747c7ac8831f84245)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3Aa86a6964de41ebcc1bfb408d474d9e12)
- [Review a focused diff](t3-thread://v2/8ce8b46d-7a03-45db-949c-974c0857ff70/thread:delegated-task:command%3Amcp%3Aaf0ad05c-88f0-4df6-9b19-fb66f00ec860%3Adelegate-task%3A78a43102bfa008f63142e00c1132afdf)

## 合并时的调整

消融只量了编码智能体在两项 outbox 任务上的表现，三个条件打平。它不能说明面向人的文档对部署者有没有用。合并时保留了 `README.md`、`README.zh-CN.md`、`SECURITY.md`、`docs/protocol.md`、`docs/node-cli.md`、`deploy/cloudflare.md` 和 `recipes/generic-webhook.md`，并删除了“落选手册必须缺席”的测试。`AGENTS.md` 不超过 25 行的检查保留。其余内容按审计分支合并。
