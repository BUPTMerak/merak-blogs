---
title: "Agent 白盒审计实践：DubhentVuln"
description: "从固定层级污点工作流、开放式状态板、静态分块到免编译代码图四级漏斗，记录 DubhentVuln 半年内三次架构重构踩过的坑与 AI4Sec 白盒挖洞实践。"
author: "iPlayForSG"
pubDate: 2026-12-31
slug: "dubhent-vuln"
tags:
  - AI4Sec
  - Agent
  - CodeAudit
draft: false
skip-push: false
---

## 前言

作者以前是围绕着 Windows 逆向展开学习的，但是在 25 年下半年被 AI 大人打到道心破碎后认为古法安全完蛋了，所以 All in AI4Sec 了，以下是在 AI 大人的辅助下总结的一些对于白盒漏洞挖掘的实践与思考。

做过古法代码审计的同学应该都有体会，CodeQL、Semgrep 这类传统 SAST 写规则的门槛不低，强依赖完整编译环境，而且很难覆盖业务逻辑洞。现在 Coding Agent 读代码和调工具的能力已经挺成熟了，很自然就会想：能不能直接搭一套 Agent 系统，丢个大型仓库进去自动化挖白盒洞？

过去半年，我在写 DubhentVuln 的过程中把这条路从头到尾试了一遍。有一说一，一个人写 Agent 有个最大的好处：我想推倒重来的时候不需要跟任何人拉个会商量什么东西。过去五个月里，DubhentVuln 经历了三次架构重构，最大的一次重构，单次提交就把写了几个月的两万两千多行旧引擎代码一次删干净了。

这里我想结合核心代码和几个案例，聊聊这四代架构我分别试了什么思路、在什么地方出了问题，以及改到现在这套设计的一些考虑。反正各位能看见 [https://github.com/BUPTMerak/DubhentVuln](https://github.com/BUPTMerak/DubhentVuln) 内部开源的代码，我就带着代码写了。

希望能给我一些往下迭代的思路，虽然大概率只能黏住基模大人不断提升的鞋底罢了，笑。

## 初代架构：固定层级的污点分析工作流

Dubhent 最早是 SilentE 先生写来跑 CTF 解题的底座。7 月底我往里加代码审计（CodeAudit）功能的时候，一开始考虑的是最直观的做法：把传统的污点分析（`Source -> Propagation -> Sink`）直接翻译成一套固定层级的 Agent 工作流，也就是当时的 `dubhent-workflow`。

内置的主力工作流叫 `external-flow-analysis`，结构是一棵很规整的三层有向无环图，摘自早期 `builtins.rs` 的定义大概是这样：

```rust
// 初代架构：固定三层扇出（Fan-out）的污点分析工作流
WorkflowDefinition {
    workflow_id: "dubhent.external-flow-analysis".into(),
    levels: vec![
        // Depth 0: 扫全仓枚举外部入口，不在这一层报洞
        WorkflowLevel {
            depth: 0,
            multi_output: true, // 输出 N 个入口，触发下一层 N 路扇出
            output_fields: fields(&[
                ("external_entrypoint", String),
                ("entrypoint_location", String),
                ("entrypoint_reachability", String),
            ]),
            ..
        },
        // Depth 1: 针对每个入口启动独立任务，追踪可控数据流
        WorkflowLevel {
            depth: 1,
            multi_output: true, // 每个入口再拆出 M 条可疑数据流
            output_fields: fields(&[
                ("reachable_flow", String),
                ("flow_evidence", Array),
                ("security_boundary", String),
            ]),
            ..
        },
        // Depth 2: 逐条数据流检查过滤与权限约束，输出最终 Finding
        WorkflowLevel {
            depth: 2,
            output_fields: fields(&[
                ("file_path", String), ("line", Number),
                ("trigger_flow", Array),
                ("malicious_input_example", String),
            ]),
            ..
        },
    ],
}
```

刚写完的时候感觉结构挺清晰的，职责分离，按层分发子任务，还支持断点续跑，而且，还真能审出 0 Day。但是，跑了两个月后，几个结构性问题就全暴露出来了。

### 1. 扇出开销与单线视野

首先是扇出带来的开销和上下文割裂。假设 Depth 0 枚举出 30 个入口，每个入口在 Depth 1 拆出 3 条数据流，到 Depth 2 就是上百个独立的 Agent 会话。Token 消耗随层数成倍增加，但每个子任务只能顺着上游传下来的这一条线看代码，看不到项目里其他接口是怎么写的。

这种视角下，漏写校验或者不同接口校验不一致的逻辑洞基本是盲区。这里看两段我在后续版本里实测挖到的漏洞逻辑：

```rust
// 案例 A（某 Rust 密码托管服务）：多协议鉴权不对称
// 常规 HTTP API 的 Guard 校验了设备未删除且 security_stamp 未重置：
if device.is_deleted() || user.security_stamp != claims.security_stamp {
    return Err(AuthError::Revoked);
}

// 但同一个项目里的 WebSocket 实时通知端点 /hub，握手时只验了 JWT 签名：
let claims = decode_jwt(&query.access_token)?;
subscribe_user_events(claims.user_uuid, ws_stream).await; // 设备被管理员踢掉后依然能继续收通知
```

```sql
-- 案例 B（某 Go 消息推送服务）：SQLite ACL 优先级反转
-- 本意是让具名用户规则优先于 '*' (Everyone) 通配规则，结果写成了按名字排序：
SELECT permission FROM user_access
WHERE topic = ? AND (username = ? OR username = '*')
ORDER BY username ASC LIMIT 1;
-- ASCII 里 '*' (42) 排在所有字母前面，直接把具名用户的显式封禁 / 放行规则覆盖了
```

这两个问题里既没有 `Command::new`、`raw_sql` 之类的危险函数（Sink），也不是一条线性的污点传播链。只顺着单根管道查 `Source -> Sink`，看不到隔壁 HTTP 接口是怎么验权的，也看不出那条 SQL 把权限优先级搞反了。

### 2. Depth 0 的召回瓶颈与误差放大

整棵工作流树的召回上限完全卡在第 0 层。几千个文件的仓库，让单个 Agent 靠跑 `rg` 把所有外部入口找全，本身就很不稳定。第 0 层一旦漏掉入口，后面两层再怎么调也是零召回。

反过来的情况更麻烦：如果第 0 层把某个测试桩或者废弃的 Handler 误当成生产环境入口传了下去，第 1 层和第 2 层的 Agent 基本不会去质疑上游给定的前提，只会顺着这个错误前提继续往下推导，最后凑出一份逻辑闭环、Payload 齐全、但实际环境根本触发不了的假报告。这个是最狗屎的，经常性地一次任务拉出来几十坨报告，复核一次全是假洞。

### 3. 单向流程缺乏回溯

平时人工审代码，看到一半产生怀疑，很自然会掉头去查另一个模块的配置，或者进环境发两个包试一下，走不通就换个方向。但是这种固定深度的单向 DAG 跑完一层就冻结一层，做不到这种回溯验证。

## 第一次重构：开放式研究状态机

11 月中旬我做了第一次大改，把 `dubhent-workflow` 和旧调度器全部删掉，重写了纯状态机 `crates/dubhent-audit`，同时配了一套验证网关 `crates/dubhent-validation-gateway`。

这一版换了一种思路，想模仿人做漏洞研究的过程，在后端维护一块状态板（Research Board）。状态板上记录四类对象：`Surface`（攻击面）、`Observation`（读代码或跑测试拿到的记录）、`Hypothesis`（写明攻击者权限、影响对象和跨越的权限边界）以及待复核的 `Candidate`。实际上就是 cairn，artex 等用的那种白板架构的变体。唉，又是类 artex。

为了解决模型经常瞎编行号的问题，模型提交的源码证据不允许带代码正文，只传相对路径和起止行号。Rust 端在只读工作区里现场核对文件 SHA-256 和行号范围，一旦越界，直接在报错里把文件实际总行数返回去让它修正，免得重试的时候继续盲猜：

```rust
pub enum SourceFingerprintIssue {
    InvalidPath,
    NotFoundOrSymlink,
    FileTooLarge,
    NonUtf8OrBinary,
    LineRangeOutOfBounds {
        requested_end: u32,
        actual_lines: usize, // 直接返回实际总行数，避免重试盲猜
    },
}

pub fn inspect_range(&mut self, r: &SourceReference) -> Result<(String, u64), SourceFingerprintIssue> {
    let source = self.read_cached(&r.path)?;
    if r.line_start > 0 {
        if let Some(actual_lines) = source.lines {
            if r.line_end as usize > actual_lines {
                return Err(SourceFingerprintIssue::LineRangeOutOfBounds {
                    requested_end: r.line_end,
                    actual_lines,
                });
            }
        }
    }
    Ok((source.hash.clone(), source.bytes))
}
```

调度上则引入了一个专门的 LLM Planner，每轮读取状态板，动态派发三类动作：`Inspect` 去源码里继续追某个假设，`Experiment` 通过本地 Loopback MCP 网关进内网隔离的 Docker 容器或 SSH 靶场，拿正常请求和恶意输入做对比测试，`Review` 则由独立任务负责最后的复核。

这套机制确实跑出了几个能在容器里直接打通 PoC 的真洞。但在随后连续八九轮压误报的小迭代里，我把路走歪了：每碰到一个具体误报，我就往 `Review` 状态机里加一道全局必填的校验项。

当时的叠加过程大概是这样：

- 测某开源网盘的 WebDAV 模块时，模型报了个“允许特定目录写入”，但其实同一个账号走普通 HTTP `multipart` 上传本来就有更宽的写入权限。为了拦住这种误报，我加了 `baseline_equivalence`，要求模型把同一个权限下其他普通接口能干的事全列出来对比一遍。
- 测某代码托管平台的镜像上传会话时，知道会话 UUID 确实能跨命名空间操作，但高熵 UUID 在常规流程里根本拿不到。于是我又加了 `identifier_acquisition`，要求模型先证明攻击者怎么拿到这个 ID。
- 后面每遇到一类边缘情况就再补一个必填字段，叠到最厚的时候，一个候选想通过 `Review` 成为正式 Finding，必须同时填满下面整个结构：

```rust
// 当时叠到最臃肿的复核检查结构
struct LegacyReviewContract {
    // 七项证明条件必须全部为 Supported 且各自绑定已核验的 Observation ID：
    // Deployment, AttackerAuthority, InputDelivery, SecurityBoundary,
    // Impact, Counterevidence, SourceIntegrity
    checks: [ObligationCheck; 7],

    // 必须把同权限的其他普通接口列出来，证明当前接口确实越界了
    baseline_equivalence: BaselineEquivalence,       // ExceedsBaseline | Equivalent | Unknown
    baseline_closure_status: BaselineClosureStatus,  // Complete | Incomplete
    baseline_alternatives: Vec<BaselineAlternative>, // 每个替代接口还要绑源码 Observation

    // 涉及 ID/句柄时必须证明攻击者怎么在正常流程里拿到它
    identifier_acquisition: IdentifierAcquisition,   // ProvedInScope | UnprovedOutOfBand | ...

    // 运行期验证列表与逐项绑定的容器执行记录
    requires_runtime_verification: bool,
    runtime_verification_obligations: Vec<ProofObligation>,
    runtime_verification_status: RuntimeVerificationStatus,
}
```

纯正的 AI Slop，大坨狗屎。

到了 12 月初，有了一些神秘渠道的 token 后，我拿 6 个不同语言栈的开源服务端项目，配了隔离的多账号的 Docker 靶场跑全量评测，跑完看了一眼统计：6 个任务一共烧了 119.8M Token。其中两个 Go 后端项目各自消耗了 41.50M 和 41.14M Token，最后还因为反复提重复假设、满仓库翻文件凑上面的自证字段，被预算上限截断在未跑完的 `partial` 状态。

翻完运行日志，问题其实出在两处。

一是让 LLM 当全局动态 Planner 的开销失控了。状态板上的观察记录涨到几百条之后，每轮喂给 Planner 的快照都在变，KV Cache 基本没法命中；而且面对几十万行的陌生仓库，模型很容易盯着两三个死胡同假设反复派发 `Inspect` 空转。这个其实有点像是白板共享机制在大任务下的必然问题，现在大家都没啥好的解决办法。

二是靠堆砌自证表单压不住误报。提出假设的会话本身就带有确认偏误，准入字段定得越繁琐，它越会花几百次工具调用去全仓找材料“交作业”；反过来稍微碰到一点不确定的部署配置，又会因为填不满必填项而直接放弃上报，把真洞也一起卡死了。我说 GPT 写的代码都是傻逼有没有懂的。

这之后，我先做了一次清理，把这批过度防御的门控全拆掉，随后直接开始了第二次重构。

## 第二次重构：收回调度权与 KV Cache 优化

第二次重构的思路很明确：把全局覆盖和调度权从 LLM 手里收回来，交给确定性的 Rust 代码；模型只负责在边界固定的局部上下文里做推理。这一版直接删掉了整个 `planning.rs` 和旧的覆盖率状态机，代码净减了七千多行。

具体落地的改动主要有四块。

### 1. 静态分块，先审鉴权核心

在发任何一次 LLM 请求之前，Rust 端先扫一遍只读仓库里的路由、RPC、序列化器、鉴权中间件和危险函数调用，过滤掉测试与数据库迁移脚本，按目录结构和 `1,800` 行上限先把代码分好块。

这里做了一个先后顺序的区分：程序会先把认证、Session、Token 签发和全局权限中间件相关度最高的文件挑出来，组成最多 3 个 `Auth Core` 切片最先跑，提炼出项目的全局鉴权规则（代码里叫 `auth_invariants`），再作为公共背景塞进后续所有业务切片。同时，每个业务切片派发时已经把文件里的函数行号、路由位置和对应代码直接放进了 Prompt，减少模型自己跑 `rg` 找文件的轮次。

### 2. 四个固定检查方向

为了覆盖前面提到的那些没有显式危险函数的逻辑洞和状态洞，我把每个切片的检查单固定成了四个方向（`crates/dubhent-audit/src/model.rs`）：

1. `ownership_and_tenant_isolation`：越权与租户隔离（水平/垂直越权、查库漏了归属过滤、管理或初始化接口遗漏 check 等）；
2. `nested_reference_and_mass_assignment`：嵌套对象引用与状态一致性（比如更新接口直接按前端传的 `id` 去改关联子对象，结果把别人的触发器或 Webhook 给改了；或者余额、份额计算不一致，重入导致中间状态错乱等）；
3. `credential_and_protocol_asymmetry`：多协议与多凭据校验不一致（比如 HTTP、WebSocket、gRPC 几套入口的鉴权逻辑对不上，签名或 Nonce 重放，开了 2FA 之后旧 Token 还能接着用）；
4. `dangerous_sink_and_state_lifecycle`：危险函数、旧凭据未失效与并发竞态（常规的注入 / 路径穿越 / SSRF，改密码或软删除后分享链接和长连接没断开，并发全行 `upsert` 把刚封禁的账号又覆盖回正常状态，还有 CI Workflow 脚本注入）。

### 3. 锁死前缀与 95% KV Cache

多轮白盒审计对 KV Cache 非常敏感，缓存命中率直接决定了单次任务的成本和耗时能不能接受。有一次我在 5 个不同语言的高 star 开源项目上跑回归测试，发现加权缓存命中率掉到了 `54.09%`。排查后我把 `runners/audit/src/prompts.rs` 改成了固定前缀结构，把不会变的内容全挪到最前面锁死：

```rust
// 系统规则固定不变；任务级上下文在会话初始化时一次性写入前缀，后续轮次不再改动
pub(crate) fn session_anchor(
    profile: &ResearchProfile,
    target: &Value,
    skill_instructions: &str,
    repo_map_md: &str,    // 全仓文件 [1..=EOF] 行号边界与顶层符号表
    topology_md: &str,    // 仓库目录与模块概览
) -> String {
    format!(
        "[FROZEN_TASK_ANCHOR — 后续续跑 Turn 将复用本前缀以保持 KV Cache 命中]\n\n\
         Frozen Profile:\n{}\n\nFrozen Target Context:\n{}\n\n\
         {}\n\n{}\n\nRepository Structural Map:\n{}",
        serde_json::to_string(profile).unwrap_or_default(),
        serde_json::to_string(target).unwrap_or_default(),
        skill_instructions.trim(),
        topology_md.trim(),
        repo_map_md.trim(),
    )
}
```

配合复用建好缓存的会话池、控制每轮新追加的内容长度，同时在 Codex Driver 层固定 `model_context_window` 并关掉远端动态上下文覆盖（避免运行中途频繁触发自动上下文压缩把前缀冲掉），拿同一组 5 个开源项目重跑后，加权 KV Cache 命中率从 `54.09%` 升到了 `95.39%`，甚至其中 4 个项目全程 0 次自动压缩。同等预算下确认的真实漏洞从 23 个增加到了 50 个，大部分都是上面四个方向抓出来的越权、旧凭据未失效和并发竞态问题。

### 4. 独立会话复核

初审会话一旦认为自己发现了漏洞，顺着原有的上下文很难推翻自己的结论。所以我把复核拆成了完全不继承初审对话历史的独立会话，只传漏洞草稿、相关源码和全局 `auth_invariants`，固定核对三件事：入口在生产环境能不能走到（`reachability`）、前面有没有中间件或校验拦着（`guard_analysis`）、打通之后有没有实际的越权收益（`privilege_gain`）。

## 又暴露出问题：物理文件切片的局限

第二次重构在中型仓库上表现不错，我还挺满意的。但往目录层级更深、多组件混杂的大型工程上推的时候，按物理文件和行数硬切片的局限就出来了。

第一，物理切片会把跨目录的调用链截断。稍微大一点的后端工程，路由挂载在 `routers/`，中间件在 `middleware/`，业务逻辑在 `services/`，数据层在 `models/`。按目录凑 `1,800` 行切片，初审看 `services/` 切片时看不见外层路由组已经挂了管理员中间件，就会产生误报；反过来，一条横跨 4 个目录的真实利用链被拆进三个切片后，哪一轮都拼不出完整路径。

第二，分不清哪些目录对外暴露、哪些只是本地工具，也认不出项目自己封装的函数。比如跑前面提到的那个 Go 消息推送项目时，静态切片器没有区分服务端与本地客户端代码，把仓库里的命令行订阅客户端 `cmd/subscribe.go` 也切进去当服务端接口审了一遍；遇到大型项目自己封装的鉴权函数（比如 `ReqSignIn`、`RequireRepoAdmin`）或者自定义命令执行包装，写死在 Rust 里的通用正则也覆盖不到。

第三，静态复核和沙箱实验拆在两轮，导致大量候选卡在 `verification_lead`（待进一步验证）状态。复核模型一旦拿不准外层框架的隐式行为，就倾向于选这个中间态兜底。唉防御性。另外还有一个实际踩到的坑：初审有时会把“未授权读取服务端本地 `.json` 配置”夸大写成 RCE，复核模型一看代码打不出 RCE，直接判了 `dismissed`，把本来确实存在的越权读配置真洞也一起毙掉了。

## 第三次重构：免编译代码图与四级漏斗

为了解决上面三个问题，12 月下旬我做了第三次架构重构，也就是 DubhentVuln 目前在跑的架构。只能说目前没暴露出架构上的问题，但我感觉还是会有很多问题。

这一版的核心改动是废掉了按物理文件夹硬切代码块的做法：先用纯 Rust 在本地扫一遍源码，不花 Token 建出一张免编译的静态代码图（`CodeGraph`）；再花 1 轮对话让模型挑出项目自定义的鉴权函数和危险函数，由 Rust 端顺着调用图筛出可疑路径，把上下游相关的代码打包成一个个审计任务（代码里叫 `Dossier`）；最后在复核阶段同时挂上代码图和隔离靶场，把静态核对和进容器跑验证合在一轮里做完。

下面按这四步漏斗的顺序看具体实现。

### 1. 免编译多语言 CodeGraph

实际做白盒审计的时候，拿到的仓库很多在本地是编译不过的：可能缺内部私有包、缺特定系统头文件，或者一个 Monorepo 里同时混了 Go、TypeScript、Python、Rust、C#、Solidity/Move、PowerShell 和 `.github/workflows`。依赖完整编译的静态分析工具在这种场景下连图都建不起来。

所以我在 `runners/audit/src/code_graph.rs` 里用纯 Rust 写了一套不依赖外部 C 解析器、免编译的多语言静态图构建器，几秒钟内可以在百万行规模的仓库上提取出以下几类结构：

```rust
/// 组件角色分类：区分对外暴露的服务端代码、CI 脚本与纯本地工具
pub enum ComponentExposure {
    ExposedService,
    CiAndSupplyChain,
    SharedLibrary,
    LocalCliOrTool,
}

pub struct GraphSymbol {
    pub id: usize,
    pub qualified_name: String,
    pub path: String,
    pub line_start: u32,
    pub line_end: u32,
    pub is_entrypoint: bool,
    pub mutates_state: bool,
    pub guard_tokens: Vec<String>,
    pub sinks: Vec<GraphSinkHit>,
    pub callees: Vec<usize>, // 跨文件被调函数（含 OOP 继承基类与 DI 接口解析）
    pub callers: Vec<usize>, // 反向调用方索引
}

pub struct RouteBinding {
    pub component_id: String,
    pub method: String,
    pub route_pattern: String,
    pub middlewares: Vec<String>, // 外层路由组挂的中间件列表
    pub handler_symbol_id: Option<usize>,
    pub wiring_path: String,
    pub wiring_line: u32,
}

pub struct EntityLifecycle {
    pub entity_name: String,              // 如 Session / Token / Account / Pool
    pub creators: Vec<usize>,             // 创建/签发函数
    pub validators: Vec<usize>,           // 校验函数
    pub mutators: Vec<usize>,             // 修改函数
    pub revokers_or_deleters: Vec<usize>, // 注销/删除函数
}
```

除此之外，建图时还会扫一遍近期修过安全问题的 Git 提交（`GitSecurityCommit`），用来找那种“只修了一个接口，同目录其他类似写法忘了修”的漏网之鱼。

这张图在进程内通过只读 Loopback MCP（`runners/audit/src/code_graph_mcp.rs`）挂给所有 Agent，暴露了 7 个查图接口：`get_symbol_source`、`find_callers`、`find_callees`、`shortest_call_paths`、`list_routes_and_guards`、`find_entity_accessors` 和 `graph_overview`。Agent 查一条跨多个文件的调用链只需要调两三次内存图查询，不用在终端里反复跑 `rg` 把一堆无关匹配带进上下文。

### 2. 先跑一轮全局摸底，再用代码图筛可疑入口

通用正则不认识项目自定义的鉴权函数，让大模型通读全仓又不现实。折中的办法是：对中大型仓库（我的划分是生产文件 >= 36 或代码 >= 1.2 万行），开局先跑 1 轮 `Architect` 任务。

Rust 端把 `CodeGraph` 提取出的目录模块表、路由中间件样表和核心数据结构压缩成几 KB 的概览传给模型，让它输出一份当前项目的关键符号表 `ProjectSecurityRulebook`：

```rust
pub struct ProjectSecurityRulebook {
    pub excluded_components: Vec<String>,      // 不对外暴露的本地 CLI / 构建脚本 / Benchmark 目录
    pub auth_guard_symbols: Vec<String>,       // 项目自定义的鉴权中间件、权限 check 函数或合约 modifier
    pub untrusted_source_symbols: Vec<String>, // 项目自己封装的参数读取 / 反序列化函数
    pub custom_sink_symbols: Vec<String>,      // 项目封装的命令执行、外部请求或账本修改函数
    pub crown_jewel_entities: Vec<String>,     // 核心凭证、权限表或资金状态结构体名
}
```

拿到这几百字节的配置之后就不用调模型了，Rust 端直接拿着这些符号在 `CodeGraph` 上筛高风险路径（`synthesize_hypothesis_leads` 与 `build_funnel_plan`）。比如最常见的“同一个模块里其他接口都有鉴权，就某一个写接口漏了 check”，代码里的筛查逻辑简化后大概是这样：

```rust
// 检查 handler 自身或往下 2 跳之内，有没有调过 Architect 指认的鉴权函数（摘自 code_graph.rs）
let symbol_has_project_guard = |sym_id: usize| -> bool {
    let sym = &self.symbols[sym_id];
    if !sym.guard_tokens.is_empty() || matches_custom(&sym.name, &custom_guards) {
        return true;
    }
    sym.callees.iter().any(|&c1| {
        is_guard_or_custom(&self.symbols[c1], &custom_guards)
            || self.symbols[c1].callees.iter().any(|&c2| {
                is_guard_or_custom(&self.symbols[c2], &custom_guards)
            })
    })
};

// 挑出同模块里外层路由组没挂中间件、2 跳内也没调鉴权函数，但下游直接改了数据或调了危险函数的接口
for r in &self.routes {
    if is_component_excluded(&r.component_id, &r.wiring_path) { continue; }
    let guarded = !r.middlewares.is_empty()
        || r.handler_symbol_id.is_some_and(&symbol_has_project_guard);
    if !guarded && handler_mutates_or_hits_sink(r.handler_symbol_id) {
        anomaly_routes.push(r);
    }
}
```

随后 `build_funnel_plan` 按四个优先级生成审计任务（`Dossier`）：

1. 认证与权限核心代码（`Auth Core`），最先跑，摸清全局鉴权是怎么做的；
2. 代码图直接筛出来的高疑点路径：包括上面那种同模块唯独漏了 check 的路由、从外部入口连到危险函数的多跳调用链、核心结构体（比如 Token / Session）有签发没注销的地方，以及近期安全修复 Commit 附近写法类似的代码；
3. CI/CD 配置（`.github/workflows/*` 这类 YAML 没有函数调用边，单独往前排，避免按调用图聚类时漏掉）；
4. 按调用关系聚类的普通业务代码：剩下的代码不再按文件夹硬凑，而是把跨目录但有实际函数调用或继承关系的文件聚到一起审，保证同一次任务里看到的是完整的上下游。

### 3. 快筛分流与跨文件追踪

上百个任务如果全部用最高推理强度平推耗时太长，第三步拆成了两档：

- `TriageLead`（轻量快筛）：中等风险的任务先用轻量模型或低推理档位过一遍。确认前面有正常鉴权拦着，就直接标 `secure_with_guard` 结束；如果发现可控输入传到了其他文件的下游函数，就在 `follow_ups[]` 里记下目标文件、可控参数名（`tainted_inputs`）和前面已经核实过的校验（`verified_guards`）。
- `Deepen`（跨文件继续追，最多 3 跳）：调度器把可控参数名和已核实的校验打包传给主力模型，顺着调用图继续往下追，免得追到第二、三跳的时候忘了最初入口带进来的限制条件。

这里顺手修过一个队列饥饿的 Bug。早期 `Deepen` 的优先级设得比普通主干任务（`AuditSlice`）高，结果前排两三个复杂入口一旦拆出一串 `Deepen`，并发槽位就全被局部深挖占满了，后面几十个模块的常规审计一直排不上队。

后来在 `crates/dubhent-audit/src/state/mod.rs` 里改成了 1:1 交替出队（借用了 WFQ 加权公平队列的思路）：

```rust
// 统计已完成或运行中的主干任务 vs Deepen 数量，跑得少的一方拿偶数先手槽位 (0, 2, 4...)
let deepen_leads = completed_or_running_deepen < completed_or_running_primary;

let mut wfq_slots: BTreeMap<&str, usize> = BTreeMap::new();
for (idx, j) in primary_order.into_iter().enumerate() {
    let slot = if deepen_leads { idx * 2 + 1 } else { idx * 2 };
    wfq_slots.insert(&j.job_id, slot);
}
for (idx, j) in deepen_order.into_iter().enumerate() {
    let slot = if deepen_leads { idx * 2 } else { idx * 2 + 1 };
    wfq_slots.insert(&j.job_id, slot);
}
```

这样不管是单并发串行还是多并发跑，主干覆盖和局部深挖都会按 1:1 轮流出队，不会把另一边卡死。

### 4. 复核与靶场验证合进同一轮

最后一关 `Verify` 做了三处改动，主要解决之前 `verification_lead` 堆积和误杀真洞的问题。

一是启动复核前先把函数在全仓的真实调用点查出来塞进 Prompt。Rust 端直接用 `CodeGraph` 查出待审函数的所有 Caller 和路由挂载代码，贴在 `Host-Discovered Caller & Route Registration Sites` 下面。如果是只有单测调过的死代码，或者外层路由注册的地方已经包了 `AdminOnly` 中间件，复核一眼就能看出来，直接判 `dismissed`。

二是把查代码图和进沙箱打验证合进同一轮。只要任务配了 `dubhent_validation` 隔离靶场，复核会话同时能调 `dubhent_code_graph` 和容器执行接口，要求把静态核对与容器实测结果一次性填完返回：

```json
{
  "verdict": "confirmed | verification_lead | hardening_gap | dismissed",
  "reachability":   { "result": "pass", "analysis": "...", "sources": [...] },
  "guard_analysis": { "result": "pass", "analysis": "...", "sources": [...] },
  "privilege_gain": { "result": "pass", "analysis": "...", "sources": [...] },
  "experiment": {
    "outcome": "reproduced",
    "blocker_kind": "none",
    "baseline": "普通用户 B 直接请求 GET /api/resource/42 返回 403 Forbidden",
    "stimulus": "普通用户 B 通过嵌套更新接口提交 {\"child_id\": 42, \"webhook_url\": \"...\"}",
    "observed_effect": "返回 200 OK，复查数据库确认用户 A 的私有子对象被跨租户覆写",
    "limitations": []
  },
  "remediation": "..."
}
```

这里有个实际踩坑后的细节：如果不限制在宿主机上读文件的次数，很多模型拿到复核任务后会习惯性地在只读目录里连跑十几轮 `Get-Content` 或 `rg`，把工具步数耗完了都还没进沙箱。所以我把宿主侧的补查卡死在 6 次图查询以内，逼它把剩下的步数拿去容器里发真实请求，或者直接调容器里现成的 `cargo test`、`go test`、`pytest`、`forge test` 做正常请求与恶意输入的对比测试。只有代码层面确定能走通，但动态触发强依赖容器里没法自己搭或 Mock 的外部专有服务（比如云厂商远端 IAM / Spanner）时，才允许留作 `verification_lead`。

三是别因为初审夸大危害就把真洞直接毙了。以前初审草稿吹成 RCE，复核进容器一试发现打不出 RCE，就直接判 `dismissed` 了；但有时候同一个接口虽然打不出 RCE，确实能未授权读到服务端本地的敏感 `.json` 配置，或者能越权读别人的元数据。所以我改了规则：只要实测确实打出了越权收益，哪怕危害没初审写得那么夸张，也按实际打出来的效果把标题和级别降下来，照样按 `confirmed` 收录。

### 5. 按底层触发点去重与多 Agent 驱动

最后提两个收尾的工程模块：

- 按底层 Sink 二次去重（`crates/dubhent-audit/src/dedup.rs`）：大项目里经常有四五个不同的 API 路由最后调到了同一个没做路径过滤的底层下载函数，只按入口去重会报出 5 条实质一样的洞。现在的做法是先把漏洞归到 13 个类别里（比如 `path_archive_traversal`、`state_reentrancy_callback`、`numeric_overflow_rounding` 等），入库时先按同文件同函数合并一次，最后出报告时再看调用链最后一跳落到的底层函数做二次合并。
- 多 Agent 驱动层：`drivers/` 下目前接了三套驱动，包括对接 Codex `app-server` 的隔离驱动、对接 Antigravity ACP 常驻进程的驱动（用来复用已经预热好的 MCP 连接），以及通用的 `cli-agent` 驱动（用来跑 Claude Code、Gemini CLI 这类命令行工具，Windows 下用 Win32 Job Object 绑了子进程树，超时或取消的时候整棵进程树一起杀干净）。

哈基米居然能接进 agent 用来挖洞而且不被 filter，我是真的没想到。氖基米确实比 deepseek flash 强的多啊。

## 一点总结

感觉这几个点算是比较通用的有用：

1. 先把传统代码能干的活和大模型该干的活分清楚。扫目录、连调用图、查路由挂了哪些中间件、核对文件行号和哈希，这些写点 Rust 几秒钟就跑完了，没必要烧几千万 Token 让模型在命令行里靠 `grep` 自己记账。模型真正好用的地方，是把上下游代码摆到它面前之后，让它判断“这里查了 `item_id` 却没核对 `tenant_id`”或者“改了密码但没踢掉存量长连接”。先做一遍静态真的又省时间又省钱。
2. 先让模型认一遍项目自己的关键函数，再用静态代码图去全仓筛。写死正则认不出项目自己封装的鉴权函数，直接让大模型通读全仓又太贵。折中一下，开局花 1 轮对话让模型看着目录和路由概览把项目的鉴权函数、输入源和核心数据结构挑出来，后面全仓筛可疑路径的活交给本地静态图去跑，省钱而且覆盖全。
3. 压误报别靠逼模型写自证材料。让提假设的同一个会话去填七八项证明表单，它只会满仓库翻文件凑字数。不如换个干净的新会话做复核，先把这个函数在全仓的真实调用点贴进去（省得把没接线的死代码当成洞），再让它进隔离容器发两个包对比一下正常请求和攻击请求的结果，误报自然就下去了。
4. 多轮审计一定要算好 KV Cache 的账。前面固定不变的规则和仓库结构锁死不动，每轮新塞进去的内容控制住长度，再把上下文窗口固定住避免跑着跑着触发自动压缩把前缀冲掉。缓存命中率在 `95%` 还是 `50%`，跑下来的账单和耗时完全是两码事。如果你有无限欢乐豆系统就当我没说这点。

当然，现在的 DubhentVuln 也还有几块没彻底解决的问题：

- 动态反射和宏展开导致的断边：免编译轻量 `CodeGraph` 图的是多语言兼容和建图速度，遇到运行时字符串拼接反射调用、复杂过程宏展开或者大量靠框架约定隐式绑定的路由时，静态调用边还是会断，目前只能靠快筛阶段模型看出不对劲后手动调工具补查。
- 复杂靶场的搭建成本：对于单容器应用，或者能在容器里直接借现成的单测框架（`go test`、`pytest`、`cargo test`、`forge test`）写复现的目标，现在的动态复核跑得挺顺；但如果目标依赖多个外部中间件和特定初始化数据，前期搭隔离环境、搞测试账号还是得花不少人工配置精力。
- 跨异步队列和定时任务的二阶漏洞：顺着同步调用链追 3 到 4 跳目前比较稳，但对于“接口 A 把脏数据写进数据库或消息队列，过一会儿由后台 Worker B 异步消费时越权”的二阶问题，现有的结构体读写索引只能覆盖一部分明显模式。

如果大家有好的 idea 欢迎一起交流，或者跟我一觉睡到 agi 的到来，到时候也就不用研究 ai4sec 了。
