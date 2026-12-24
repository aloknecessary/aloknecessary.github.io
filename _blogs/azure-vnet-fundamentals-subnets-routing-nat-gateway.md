---
title: "Azure VNet Fundamentals: Subnets, System Routes, and Why Outbound Access Is a Choice"
date: 2026-12-01
last_modified_at: 2026-11-25T12:41:20+05:30
author: Alok Ranjan Daftuar
description: "An Azure VNet looks like a VPC with different names, but subnets span zones, there is no internet gateway, and outbound access is an explicit choice between NAT Gateway, public IPs, and load balancer rules. This post covers the foundations the rest of the Azure Network Architecture series builds on."
excerpt: "An Azure VNet looks like a VPC with different names, and that assumption causes most of the early confusion. Subnets span zones, there's no internet gateway, and whether a VM can reach the internet depends on an outbound method you pick deliberately."
keywords: "azure vnet, subnets, system routes, udr, nat gateway, outbound access, dual-stack ipv6, azure networking fundamentals, terraform"
twitter_card: "summary_large_image"
categories:
  - cloud
  - networking
tags: [azure, vnet, subnets, udr, nat-gateway, system-routes, ipv6]
subcategory: networking
series: "Azure Network Architecture"
series_order: 1
---

The shortcut for anyone arriving from AWS is to translate: VNet is VPC, subnet is subnet, route table is route table. The nouns do line up, and that makes the differences easy to miss. A subnet isn't pinned to one availability zone. There's no internet gateway to attach and no route you add to make a subnet "public". Routes exist that you never created. And the question "can this VM reach the internet?" has no single switch; it depends on which of several outbound methods applies.

This article covers the foundations the rest of this series builds on: address space, subnets, the routing model, outbound access, and a short section on IPv6. It's written for someone starting fresh on Azure, with side notes for readers who know the [AWS VPC fundamentals](/blogs/aws-vpc-networking-fundamentals/) and want the mapping.

## A VNet is regional, and subnets span zones
|  |
A virtual network is scoped to a **region and a subscription**. Inside it, a **subnet is not tied to an availability zone**. A subnet exists across all the zones in its region, and zone placement is a property of the resources you deploy into it: a VM or a public IP is zonal, or zone-redundant, independent of which subnet it sits in.

This is the first real difference from AWS, where a subnet lives in exactly one AZ and a three-AZ design needs three subnets per tier. On Azure, a tier is usually one subnet, and you spread resources across zones within it.

| Concept | AWS | Azure |
| --- | --- | --- |
| Network | VPC (regional) | VNet (regional) |
| Subnet scope | One availability zone | Whole region (spans zones) |
| Subnets per tier for 3 zones | 3 | 1 |
| Internet attachment | Internet gateway + route | None; system route plus an outbound method |
| Outbound NAT | NAT gateway (per AZ) | NAT Gateway (attached to subnet) |
| Route tables | Per subnet | Per subnet, with system routes underneath |
| Filtering | Security groups + NACLs | Network security groups (NSGs) |
| Reserved IPs per subnet | 5 | 5 |

## Address space and subnets

A VNet has one or more **address spaces**, written as CIDR blocks, and subnets are carved out of them. The arithmetic from the AWS fundamentals applies unchanged: the number of addresses in a block is `2^(32 - prefix)`, and Azure reserves five addresses in every subnet (the network address, the default gateway, two for Azure DNS, and the broadcast address). A `/24` therefore gives 251 usable addresses.

Two Azure-specific things shape subnet design from the start.

**Some services require a dedicated subnet with a fixed name.** VPN and ExpressRoute gateways need a subnet called `GatewaySubnet`. Azure Firewall needs `AzureFirewallSubnet`, and Azure Bastion needs `AzureBastionSubnet`. These names are exact, and each service has minimum size requirements (commonly a `/26` for Firewall and Bastion, and a `/27` recommended for gateways). Check current requirements when sizing, and reserve these subnets in the plan rather than squeezing them in later.

**Subnets can be delegated** to a specific service (for example, certain App Service or database integrations), which then manages the subnet's resources. A delegated subnet generally can't be shared with unrelated workloads.

```hcl
resource "azurerm_resource_group" "net" {
  name     = "rg-network-prod"
  location = "eastus"
}

resource "azurerm_virtual_network" "main" {
  name                = "vnet-prod-eus"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
  address_space       = ["10.20.0.0/16"]
}

resource "azurerm_subnet" "web" {
  name                 = "snet-web"
  resource_group_name  = azurerm_resource_group.net.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.20.1.0/24"]
}

resource "azurerm_subnet" "app" {
  name                 = "snet-app"
  resource_group_name  = azurerm_resource_group.net.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.20.16.0/20"]
}

resource "azurerm_subnet" "gateway" {
  name                 = "GatewaySubnet"   # exact name required
  resource_group_name  = azurerm_resource_group.net.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.20.255.0/27"]
}
```text

### A subnet plan for one VNet

Because subnets span zones, the plan is shorter than its AWS equivalent. A reasonable layout for a `/16` leaves gaps for growth, with the special subnets reserved at the end:

```text
10.20.0.0/16   vnet-prod-eus
├── 10.20.1.0/24     snet-web
├── 10.20.2.0/24     snet-web-reserved       (growth)
├── 10.20.16.0/20    snet-app
├── 10.20.64.0/24    snet-data
├── 10.20.250.0/26   AzureBastionSubnet
├── 10.20.251.0/26   AzureFirewallSubnet
└── 10.20.255.0/27   GatewaySubnet
```

Sizing the app tier generously matters for container platforms. With AKS in the traditional Azure CNI mode, pods draw addresses from the VNet subnet, so pod density consumes address space quickly, the same exhaustion risk the AWS series flagged for EKS. Overlay networking modes keep pod addresses out of the subnet, but check which mode a cluster uses before sizing.

If this network will ever connect to another environment, check its range against everything else you run. Overlapping address spaces block peering and hybrid connectivity outright, which is the central point of [CIDR planning for Azure-to-AWS migrations](/blogs/aws-migration-cidr-planning/).
|  |
## Routing: system routes you didn't create

Every subnet starts with a set of **system routes**, created automatically. This is the part with no clean AWS analogue, so it's worth knowing exactly what's there:

| Destination | Next hop | Meaning |
| --- | --- | --- |
| The VNet's address space | Virtual network | Intra-VNet traffic, always works |
| `0.0.0.0/0` | Internet | Everything else heads for the internet |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | None | Private ranges not in your VNet are dropped |
| `100.64.0.0/10` | None | Shared address space, dropped |

Two consequences follow. First, every subnet has a default route to the internet from the beginning; there's no step where you attach a gateway. Second, traffic to private ranges *outside* your VNet is discarded by default rather than sent anywhere, which is what stops a VM from reaching an unpeered network by accident. Other features add routes automatically too: peering adds routes for the peered address space, and VPN or ExpressRoute gateways add routes learned over BGP.

### User-defined routes

You override or extend the system routes with a **route table** (user-defined routes, or UDRs) associated with a subnet. A route has a prefix and a next-hop type: `VirtualAppliance` (a firewall or other network appliance, with its IP), `VirtualNetworkGateway`, `VnetLocal`, `Internet`, or `None`.

```hcl
resource "azurerm_route_table" "app" {
  name                = "rt-app"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name

  # Blackhole a range: traffic to it is dropped
  route {
    name           = "block-known-bad"
    address_prefix = "198.51.100.0/24"
    next_hop_type  = "None"
  }
}

resource "azurerm_subnet_route_table_association" "app" {
  subnet_id      = azurerm_subnet.app.id
  route_table_id = azurerm_route_table.app.id
}
```

UDRs are also how traffic is steered through a firewall or network appliance, by pointing a prefix at a `VirtualAppliance` next hop.

### How Azure picks a route

When several routes match a destination, the rule is:

1. **Longest prefix match wins**, the same principle as AWS.
2. If two routes have the same prefix, the tie is broken by source: **UDR beats BGP beats system route**.

That second rule is what makes UDRs powerful and dangerous. A single `0.0.0.0/0` UDR overrides the system route to the internet for the whole subnet, changing where all outbound traffic goes. That's the intent when you're forcing traffic through a firewall, and a surprise when you aren't.

A subnet can have one route table, and one route table can serve many subnets, as in AWS. The effective routes a network interface actually uses (system, UDR, and BGP merged) are what matter in practice, and they're easy to inspect:

```bash
# What routes does this VM's NIC actually use?
az network nic show-effective-route-table \
  --resource-group rg-app --name vm-app-01-nic --output table

# Where does a specific destination go?
az network watcher show-next-hop \
  --resource-group rg-app --vm vm-app-01 \
  --source-ip 10.20.16.4 --dest-ip 8.8.8.8
```

Make these two commands the first stop for any "why can't X reach Y" question, since they show what the platform decided rather than what you intended.

## Outbound access: the choice that replaces the internet gateway

The default `0.0.0.0/0 → Internet` system route says traffic *may* head for the internet. Whether it actually gets out, and with which source address, depends on the **outbound method** the VM uses. There are several, and they have an order of precedence:

1. **NAT Gateway** attached to the subnet, if there is one. It supersedes the others for that subnet.
2. **A public IP on the VM's network interface.**
3. **A load balancer's outbound rules.**
4. **Default outbound access**, an implicit, Microsoft-owned public IP assigned when none of the above exists.

The fourth one deserves caution. Default outbound access gives a VM internet access with an address you don't own and can't control: it can change, it can't be allowlisted reliably, and it's easy to depend on without realising. Microsoft has been moving new virtual networks to **private subnets**, where default outbound access is off, so a VM with no explicit outbound method simply can't reach the internet. Check the behaviour in your region and for your VNet's creation date, and treat explicit outbound as the design.

```hcl
resource "azurerm_subnet" "app" {
  name                            = "snet-app"
  resource_group_name             = azurerm_resource_group.net.name
  virtual_network_name            = azurerm_virtual_network.main.name
  address_prefixes                = ["10.20.16.0/20"]
  default_outbound_access_enabled = false   # private subnet: no implicit internet
}
```

### NAT Gateway

For predictable outbound, **NAT Gateway** is the recommended method. It's attached to a subnet, uses one or more static public IPs (or an IP prefix), and provides outbound-only translation: workloads can initiate connections, and nothing from the internet can initiate them inward through it.

```hcl
resource "azurerm_public_ip" "nat" {
  name                = "pip-nat-prod"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_nat_gateway" "main" {
  name                    = "natgw-prod"
  location                = azurerm_resource_group.net.location
  resource_group_name     = azurerm_resource_group.net.name
  sku_name                = "Standard"
  idle_timeout_in_minutes = 10
}

resource "azurerm_nat_gateway_public_ip_association" "main" {
  nat_gateway_id       = azurerm_nat_gateway.main.id
  public_ip_address_id = azurerm_public_ip.nat.id
}

resource "azurerm_subnet_nat_gateway_association" "app" {
  subnet_id      = azurerm_subnet.app.id
  nat_gateway_id = azurerm_nat_gateway.main.id
}
```

Two properties differ from the AWS NAT gateway. A NAT Gateway is **attached to a subnet** rather than living in a public subnet, so you don't need a "public" subnet to host it, and one gateway can serve many subnets in the VNet. And the original Standard SKU is **zonal**: it's pinned to one zone or placed without a zone preference, so zone resilience for outbound needs thought. A newer SKU adds zone redundancy; check current availability and limits. Each public IP provides a large pool of SNAT ports, and a gateway supports multiple IPs, so port exhaustion is a scale concern rather than a day-one one, but it's the first thing to check if outbound connections to a single destination start failing under load.

One interaction worth knowing: a UDR that sends `0.0.0.0/0` to a firewall changes the next hop before traffic reaches the internet path, so NAT Gateway is only used for traffic whose next hop is `Internet`.

### Reachability from the internet

The reverse direction, being reachable from the internet, requires a public IP (or a load balancer frontend) *and* permission from filtering rules. Standard-SKU public IPs are closed to inbound traffic until a network security group explicitly allows it. There is no route you can add to make a subnet reachable, which is the cleanest way to see the mental-model shift: on AWS a route to an internet gateway is half the condition, while on Azure exposure comes from the public IP and the filter rules.

## IPv6 in a VNet

IPv6 doesn't need a separate article in this series because the model is the same as the routing and outbound behaviour above. A VNet can be **dual-stack**: you add an IPv6 address space alongside the IPv4 one, and subnets take IPv6 prefixes of `/64`.

```hcl
resource "azurerm_virtual_network" "dual" {
  name                = "vnet-dual-eus"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
  address_space       = ["10.30.0.0/16", "fd00:db8:30::/48"]
}

resource "azurerm_subnet" "dual_app" {
  name                 = "snet-app"
  resource_group_name  = azurerm_resource_group.net.name
  virtual_network_name = azurerm_virtual_network.dual.name
  address_prefixes     = ["10.30.16.0/20", "fd00:db8:30:1::/64"]
}
```

The differences from IPv4 are mostly about who decides. Unlike AWS, which hands you an Amazon-provided block, you choose the IPv6 range yourself, including private ULA-style ranges like the one above. Public IPv6 reachability then comes from public IPv6 addresses attached to resources. Support for IPv6 varies by service and by outbound method; the original NAT Gateway is IPv4-focused, so outbound IPv6 needs a different mechanism, and newer options keep appearing. Verify each dependency before committing. For the contrast with how AWS handles it, including why every IPv6 address there is globally routable, see the [IPv6 article](/blogs/ipv6-dual-stack-vpc-egress-only-gateway/) in the AWS series.

## Troubleshooting order for "it can't connect"

1. **Effective routes.** Is the destination covered by a route, and is the next hop what you expect? A UDR default route or a `None` next hop explains most surprises.
2. **Next hop for the specific destination.** Network Watcher confirms what the platform will actually do.
3. **Outbound method.** For internet access: is there a NAT Gateway, a public IP, or a load balancer rule, and is default outbound access disabled on the subnet?
4. **Filtering.** Effective security rules at the subnet and the NIC. A reachable route with a blocking rule is the other common cause.
5. **Name resolution.** The VNet uses Azure-provided DNS by default, or custom DNS servers if configured at the VNet level. A name that doesn't resolve looks like a connectivity failure.
6. **Special subnet requirements.** Gateway, firewall, and bastion subnets need their exact names and minimum sizes; a mis-sized or misnamed subnet fails at deployment, but a subnet used for the wrong thing fails more quietly.

> 📌 **Key Takeaway**: An Azure VNet is regional and its subnets span zones, so there's no per-zone subnet duplication. Every subnet has a default route to the internet from the start, which means public versus private is decided by the outbound method (NAT Gateway, public IP, load balancer rules, or the now-retiring default outbound access) rather than by an internet gateway route. Use explicit outbound with NAT Gateway, disable default outbound access on new subnets, treat user-defined routes as powerful overrides (UDR beats BGP beats system route), and use effective routes and next-hop checks, not intent, to answer connectivity questions.
