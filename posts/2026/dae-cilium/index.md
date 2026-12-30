---
title: "Dae 和 Cilium 共存"
description: "给战队集群中的某台神秘机器配上神秘代理遇到的一些问题"
author: "BRIdGE"
pubDate: 2026-12-31
slug: "dae-cilium"
tags:
  - Linux
  - infra
  - Networking
  - Kubernetes
draft: false
skip-push: false
---

## 问题背景

要给战队服务器集群搭透明代理，原来是所有服务器统一设置一个网关，只在网关上配置代理。但是我们的网关只是一个普通的机器，会有带宽瓶颈。所以考虑给每个机器配一个dae，配置管理用ansible。

目前战队的K8s集群中的网络插件有calico和cilium。calico用的是iptables/nftables，所以dae的lan直接监听calico网卡即可。cilium则是基于ebpf tcx在linux kernel中打hook，和dae一样。

实际上，如果什么都不做把cilium和dae同时打开，dae的lan配成cilium的网卡（lxc*），dae在kernel中的hook会在cilium前面，导致cilium hook无法执行。

## veth

考虑创建一对[veth](https://man7.org/linux/man-pages/man4/veth.4.html)

```
sudo ip link add dae-pod-tx type veth peer name dae-pod-rx
```

配置一个路由表，把来源是pod网段（172.32.0.0/16）且目标是公网的包发往dae-pod-tx(169.254.250.1)，dae的lan绑定dae-pod-rx。这样就不会在同一个网卡上hook冲突。

![策略路由与路由表配置](./policy-routing.png)

## Notrack

配完路由表还有一个小问题。实际上，上述第一次经过veth转发的时候，会触发Netfilter的PREROUTING和POSTROUTING流水线，在查路由表之前就会先在conntrack记录，导致第二次Netfilter转发的时候异常。需要配一个notrack解决。用一个例子来说：

假设pod要DIRECT访问百度，各个IP如下

```
Pod：172.32.0.103
宿主机网卡 ens5f1：10.0.0.10
veth 入口 dae-pod-tx：169.254.250.1
目标（百度）：110.242.68.66:80
```

假设不配notrack，第一次转发：

`lxc* 进 → 上面配的路由表 → dae-pod-tx 出`

在PREROUTING时内核新建一条conntrack

```
Original: src=172.32.0.103  dst=110.242.68.66 sport=54321 dport=80
Reply:    src=110.242.68.66 dst=172.32.0.103  sport=80    dport=54321  (暂定)
state:    SYN_SENT
```

在POSTROUTING时走Cilium的MASQUERADE，conntrack被改写成

```
Original: src=172.32.0.103  dst=110.242.68.66 sport=54321 dport=80
Reply:    src=110.242.68.66 dst=169.254.250.1 sport=80    dport=54321  ← 错记成 veth IP
status:   SRC_NAT | SRC_NAT_DONE
```

Linux默认accept_local=0，禁止从外部接收源IP属于本机的包，防路由环路/IP欺骗。这样在dae-pod-rx->ens5f1进入协议栈的时候会直接丢包。


考虑新建一条notrack规则

`iifname "lxc*" ip saddr 172.32.0.0/16 ip daddr != {私网/集群网段} notrack`


这样在上面的流程中时就不会创建conntrack。而在

`dae-pod-rx 进 → dae 放行 → ens5f1 出`

的流程中就会看到一个正常的包，在conntrack新建

```
Original: src=172.32.0.103  dst=110.242.68.66 sport=54321 dport=80
Reply:    src=110.242.68.66 dst=10.0.0.10   sport=80    dport=54321
state:    SYN_SENT
status:   SRC_NAT | SRC_NAT_DONE
```

对于代理流量，还需要配置第二条notrack规则。

`iifname "dae-pod-tx" ip daddr 172.32.0.0/16 notrack`

同样假设Pod要走代理

```
Pod：172.32.0.103
宿主机网卡 ens5f1：10.0.0.10
veth 入口 dae-pod-tx：169.254.250.1
目标 api.ip.sb：104.26.12.31:443
```

在`lxc* 进 → 路由表 → dae-pod-tx 出`这条路中按上面配的第一条notrack不记录conntrack，到了`dae-pod-rx 进 → dae tc ingress劫持 `这里，注意到dae直接用ebpf劫持了数据包，没进入Netfilter PREROUTING就被劫持然后发送。那么在REPLY的时候，在

`dae-pod-tx->路由表->lxc*`这一步就找不到conntrack导致丢包。而加了上述notrack则会跳过这一步正常让数据包回到Cilium中。

另外上述的配置都可以让AI写到服务里然后用ansible声明式管理。

## veth 网卡随机化 MAC 带来的竞争态问题

起因是某天服务器被神秘人直接线下重启，然后这台机器的网直接炸了,好舒服呀。

排查发现是开机脚本创建随机 MAC 的 veth 虚拟网卡对后立刻写入了静态邻居条目（ARP表），此时 udev 会按系统默认策略异步改写了网卡 MAC，触发内核清空刚写入的邻居表，且同命名空间下 veth 无法通过 ARP 自动恢复

```
start_hop() {
  if ! ip link show "$TX" >/dev/null 2>&1; then
    ip link add "$TX" type veth peer name "$RX"
  fi
  ip link set "$TX" up
  ip link set "$RX" up

  ip addr replace "$TX_CIDR" dev "$TX"
  ip addr replace "$RX_CIDR" dev "$RX"

  sysctl -qw "net.ipv4.conf.${TX}.rp_filter=0"
  sysctl -qw "net.ipv4.conf.${RX}.rp_filter=0"
  sysctl -qw net.ipv4.ip_forward=1

  local rx_mac
  rx_mac=$(cat "/sys/class/net/${RX}/address")
  ip neigh replace "$RX_IP" lladdr "$rx_mac" dev "$TX" nud permanent
  ......
```

解决方法是新增systemd-udevd的`.link`配置（如`/etc/systemd/network/10-dae-pod-hop.link`）：

```
[Match]
OriginalName=dae-pod-tx dae-pod-rx

[Link]
# 让 udev 不再改 dae-pod-* 的 MAC
MACAddressPolicy=none
NamePolicy=keep
```

另外补充 dae-pod-hop 服务重建后的 dae 重载兜底 在 /etc/systemd/system/dae-pod-hop.service 的 Service 段增加了一行非阻塞重载命令，确保手动重启重建虚拟网卡时不会出现 dae 脱钩，同时在整机开机阶段（dae 尚未启动时）自动跳过不影响启动顺序：

```
ExecStartPost=-/usr/bin/systemctl --no-block try-reload-or-restart dae.service
```


对于重启丢网络配置问题，还需要关闭systemd-networkd 对外部路由和策略路由的接管清理。参考如下networkd全局配置（`/etc/systemd/networkd.conf`或`/etc/systemd/networkd.conf.d/*.conf`）

```
[Network]
ManageForeignRoutes=no
ManageForeignRoutingPolicyRules=no
```
