---
title: "完蛋！我被 systemd 包围了！"
description: "复盘裸金属服务器运维中的两起网络故障，剖析命令式脚本绕过 systemd-networkd 与 systemd-udevd 直接修改内核状态所引发的控制面冲突与异步竞态，探讨 systemd 体系下的单一事实来源与声明式运维实践。"
author: "小纯真"
pubDate: 2026-12-29T00:36:00+08:00
slug: "systemd-declarative-ops"
tags:
  - Linux
  - infra
  - systemd
  - Networking
draft: false
skip-push: true
---

## 前言

笔者在为校 CTF 战队维护一批裸金属服务器（至于为什么不上云...因为云太贵了）。相比云上封装好的环境，裸金属服务器的网络配置往往更贴近底层，我们（和 Agent 自己）也更习惯用各种脚本和 iproute2 命令直接进行网络配置。

最近在生产环境中，我们接连遇到了两个看似不相关的网络故障。在经过排查后，我们发现了这两个故障背后的共性问题，也意识到了我们在生产环境中的 bad practice。

## 故障一：不用 systemd 导致的

### 背景

我们的会议服务使用 [Jitsi Meet](https://github.com/jitsi/jitsi-meet)，该服务存在一个 WebRTC 路由器 [Jitsi Videobridge](https://github.com/jitsi/jitsi-videobridge)（下文简称 JVB）承载 WebRTC 音视频流。我们的用户大部分位于校内，但也要考虑到有用户在 v4-only 外网的可能性。为了节约流量费用，我们选择将服务部署在校内，并使用校外 TURN server 承载外网请求。

为了使位于校外的 TURN server 能够连通 JVB，我们使用校内一台拥有公网 v6 地址的主机作为网关，通过 Wireguard 连接 TURN server 和 JVB 节点，并配置路由规则，使得 TURN server 可以和 JVB 节点双向通信。

![TURN 网关与 JVB 拓扑](./turn-gateway-jvb.png)

我们在 `/etc/wireguard` 下写入配置，通过配置中的 PostUp 运行 `ip route replace` / `ip rule add` 等命令添加路由，然后创建一个 systemd unit，在系统启动后执行 `wg-quick` 根据配置创建 Wireguard 接口。

### 故障

在服务正常运行一段时间后，突然发现无法再通过外网 v4 地址连接 JVB。进一步分析发现 Wireguard 接口相关的策略路由丢失，导致流量中断。

### 排查

深入排查发现系统日志中包含：

```text
Dec 24 06:08:57 systemd-networkd[2068007]: enp1s0: Configuring with /run/.../10-netplan-enp1s0.network.
Dec 24 06:08:57 systemd-networkd[2068007]: wg0:    Configuring with /run/.../10-netplan-wg0.network.
Dec 24 06:08:57 tailscaled[849]: router: somebody (likely systemd-networkd) deleted ip rules; restoring Tailscale's
```

进而明确原因：因为系统 `unattended-upgrades` 自动更新系统库并重启依赖这些库的服务，导致 `systemd-networkd` 被重启，重新加载规则时，删掉了手动为 wireguard 配置的策略路由。

### 修复

我们将策略路由从 Wireguard 配置的 PostUp 移动到了 systemd 配置 `/etc/systemd/network/10-wg-jvb.network` 的 `[RoutingPolicyRule]` 中，并在考虑进一步将 Wireguard 相关配置一并移动进 netplan。

## 故障二：用 systemd 导致的

### 背景

我们拥有一个独立 k3s 集群，默认 cni 为 Cilium，其使用 eBPF 完成流量转发、策略执行等。我们希望在服务器上配置 [dae](https://github.com/daeuniverse/dae) 进行出网流量分流。为了避免 eBPF 冲突，我们在服务器上创建了一对 veth 网卡作为虚拟网线，将 dae 的 eBPF 应用到了这根网线而非 pod 网卡上。这对网卡的创建和配置、ARP 邻居表项的配置等集成为一个脚本，作为 systemd 单元在系统启动后、dae 启动前自动运行。

```bash
#!/usr/bin/env bash
# Replace <POD_CIDR> with your cluster's Pod CIDR.
set -euo pipefail

TX="veth-tx"
RX="veth-rx"
TX_CIDR="169.254.250.1/30"
RX_CIDR="169.254.250.2/30"
RX_IP="169.254.250.2"
TABLE="2026"
POD_CIDR="<POD_CIDR>"

# Create the hop veth pair and assign its link-local /30 addresses.
ip link show "$TX" >/dev/null 2>&1 || ip link add "$TX" type veth peer name "$RX"
ip link set "$TX" up
ip link set "$RX" up
ip addr replace "$TX_CIDR" dev "$TX"
ip addr replace "$RX_CIDR" dev "$RX"

sysctl -qw net.ipv4.ip_forward=1
# ... set rp_filter=0 on $TX and $RX

# Permanent L2 neighbor for the next hop.
# This is the entry that can be flushed if udev later rewrites $TX's MAC.
rx_mac=$(cat "/sys/class/net/$RX/address")
ip neigh replace "$RX_IP" lladdr "$rx_mac" dev "$TX" nud permanent

# Pod traffic uses table 2026: private destinations fall back to the main
# table, while everything else defaults to veth-rx via veth-tx.
ip route flush table "$TABLE" || true
# ... throw routes for 10/8, 172.16/12, 192.168/16, Pod/Service/private CIDRs, ...
ip route replace default via "$RX_IP" dev "$TX" table "$TABLE"

# Packets entering from veth-rx follow the main table.
ip rule add pref 2025 iif "$RX" lookup main
# Packets sourced from the Pod CIDR use table 2026.
ip rule add pref 2026 from "$POD_CIDR" lookup "$TABLE"

# ... load the hop's nft raw rules, e.g. nft -f /etc/nftables.d/xxx-raw.nft

# ... stop path: delete nft table, ip rules, table 2026 routes, and the veth pair
```

### 故障

在服务器重启后，pod 突然断网，提示 No route to host。进一步分析发现这对 veth 网卡的 ARP 表项丢失，导致网络不通。

### 排查

深入排查发现 veth 网卡对应的 `/sys/class/net/<网卡名>/addr_assign_type` 的值为 3，与预期不符：配置脚本创建 veth 网卡后，MAC 地址由内核随机分配，`addr_assign_type` 应该为 1。

根据 [Linux 内核文档](https://www.kernel.org/doc/Documentation/ABI/testing/sysfs-class-net)，`addr_assign_type` 的取值和含义分别为：

```text
== =============================
0  permanent address
1  randomly generated
2  stolen from another device
3  set using dev_set_mac_address
== =============================
```

同时，网卡的 ipv6 本地链路地址也与当前 MAC 不符。判断有用户态程序手动修改了网卡的 MAC 地址。

在服务器上手动创建一个 veth 虚拟网卡后，等待一段时间，发现 MAC 被异步地修改了。进一步检查发现系统 `/usr/lib/systemd/network/99-default.link` 中有 `MACAddressPolicy=persistent`，判断是创建网卡的 `uevent` 使得 `systemd-udevd` 按照策略，为其绑定了一个跨启动稳定的 MAC。而 Linux 内核的行为是，当接口的 MAC 地址改变时，清除接口的 ARP 表项。

因为我们系统的配置是 `accept_local=0`，若接收方收到 ARP 请求对应的源 IP 在接收的 `netns` 中对应有效的本机地址，那么内核就会拒绝响应。我们创建的 veth 网卡对位于同一 `netns` 中，满足这个条件，因此 ARP 表项被删除后，无法通过网卡的 ARP 请求自动创建，就导致 pod 的 No route to host。

### 修复

我们为 veth 网卡对应的接口配置了 `.link` 配置：

```text
MACAddressPolicy=none
NamePolicy=keep
```

从而避免 `systemd-udevd` 修改网卡的 MAC。

## 故障复盘与根因分析

回顾这两个故障，其根因如出一辙：我们使用脚本的方式，绕过 systemd，去修改了其本已接管的子系统的状态。

在故障一中，我们通过 `ip route replace` 修改了接口的策略路由，而这样的路由在 `systemd-networkd` 的网络配置中并不存在，造成了声明状态与系统实际状态的不一致。在 `systemd-networkd` 重载时，按配置删除多余的策略路由，将网络状态对齐到声明的期望状态。

在故障二中，我们在脚本执行 `ip link add` 添加虚拟网卡后，误认为命令返回就是终态，从而读取其 MAC 地址。然而内核状态变更触发了用户态 `systemd-udevd` 守护进程的异步处理，即修改接口的 MAC 地址，导致了脚本与守护进程的竞态。

面对这样的故障，一些运维人员和不太聪明的 Agent（咬牙切齿）常常不去分析根因，而是使用打补丁的方式修复：创建看门狗定时检测并修复 ARP 表项、在网卡配置脚本中加入 `sleep` 等。然而这样做实际上是在系统上留下“脚本”和“systemd”两个互不知情的写入者，导致配置管理的脑裂状态。

## 完蛋！我被 systemd 包围了

谈到声明式配置，大家通常会想到 Kubernetes 或 NixOS。然而在现代 Linux 发行版中，我们已经被 systemd 包围了。systemd 早已不是单纯的 init，它的一众组件（`systemd-networkd`, `systemd-udevd`, `systemd-resolved`, `systemd-logind`, `systemd-sysctl` 等）共同构成了单机的声明式控制面，由这些组件的配置单元共同声明期望状态。

在 Linux 系统下，我们（和 Agent）通常习惯直接调用命令改变系统状态，例如使用 `ip addr` 手动设置网卡 IP 地址，或修改 `/etc/resolv.conf` 改变 DNS。然而网卡通常由 `NetworkManager` 或 `systemd-networkd` 等网络服务管理，DNS 通常由 `systemd-resolved` 管理。如果直接修改，很有可能重蹈覆辙。

良好的声明式实践，不一定要将所有的逻辑都塞进 systemd 配置，但一定要坚持单一事实来源的原则。对于能够用配置单元（`.netdev`, `.network` 等）表达的终态，可以彻底删掉外部胶水脚本，让对应的 `systemd-*` 组件去做幂等收敛，从而享受声明式配置带来的好处。对于不能完全用配置文件表达的逻辑，可以交给外部程序或脚本，但必须在对应 systemd 组件的配置里显式声明由外部管理，让出控制权。

有趣的是，若非单独提醒，如今的 Coding Agent（例如笔者的 dsh+deepseek-flash-1214）也天然偏爱命令式操作。“在容器中执行命令 -> 观察状态 -> 获取反馈”已经成为了模型后训练中的标准范式。这导致了两个隐蔽的偏差：

1. 训练沙盒大多是精简的容器环境，里面根本没有 `systemd-networkd` 这类守护进程在后台做状态对齐，敲一行 `ip` 命令或直接写配置文件就是终态。
2. 强化学习的奖励信号往往只看当前回合的测试是否通过，而无论是几周后 `unattended-upgrades` 引发的服务重启，还是宿主机冷启动时的 `uevent` 异步竞态，都在模型的观测窗口之外

于是，当习惯了无状态容器的 Agent 来到真实的裸金属服务器上，就会自信满满地写出后患无穷的命令式脚本。

## 结语

在互联网上并不少见对 systemd 的批评，认为其管得太宽。但不可否认的是，这套庞杂的组件确实把原本散落在众多 Shell 脚本、cron 任务和发行版方言里的系统状态，收拢成了行为确定的配置模型。很多时候我们觉得 systemd 在捣乱，是因为还在沿用上古时代的命令式直觉，试图绕过 systemd 强行修改状态。

在被 systemd 包围的世界里，先确认好资源的归属，再做出修改，运维才能不烧心。
