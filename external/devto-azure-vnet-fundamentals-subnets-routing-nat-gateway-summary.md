---
title: "Azure VNet Fundamentals: Subnets, System Routes, and Why Outbound Access Is a Choice"
published: false
description: An Azure VNet looks like a VPC with different names, but subnets span zones, there's no internet gateway, and outbound access is an explicit choice you make deliberately.
tags: azure, networking, terraform, cloud
canonical_url: https://aloknecessary.in/blogs/azure-vnet-fundamentals-subnets-routing-nat-gateway/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of an Azure virtual network — glowing subnet blocks span across three availability zones without boundaries, a NAT gateway node sits at the edge controlling outbound arrows, and system route lines radiate automatically from each subnet. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

The shortcut for anyone arriving from AWS is to translate: VNet is VPC, subnet is subnet, route table is route table. The nouns do line up, and that makes the differences easy to miss. A subnet isn't pinned to one availability zone. There's no internet gateway to attach. Routes exist that you never created. And whether a VM can reach the internet depends on which of several outbound methods applies.

This post covers the foundations the Azure Network Architecture series builds on: address space, subnets, the routing model, outbound access, and IPv6.

---

## Subnets Span Zones

A VNet is scoped to a region and a subscription. A subnet is not tied to an availability zone — it exists across all zones in its region. Zone placement is a property of the resources you deploy, not the subnet.

This is the first real difference from AWS, where a subnet lives in exactly one AZ and a three-AZ design needs three subnets per tier. On Azure, a tier is usually one subnet, and you spread resources across zones within it.

| Concept | AWS | Azure |
| --- | --- | --- |
| Subnet scope | One availability zone | Whole region (spans zones) |
| Subnets per tier for 3 zones | 3 | 1 |
| Internet attachment | Internet gateway + route | None; system route + outbound method |
| Outbound NAT | NAT gateway (per AZ) | NAT Gateway (attached to subnet) |
| Filtering | Security groups + NACLs | Network security groups (NSGs) |

Some services require a dedicated subnet with a fixed name — `GatewaySubnet`, `AzureFirewallSubnet`, `AzureBastionSubnet`. Reserve these in the plan rather than squeezing them in later.

## System Routes You Didn't Create

Every subnet starts with system routes created automatically:

| Destination | Next hop | Meaning |
| --- | --- | --- |
| VNet address space | Virtual network | Intra-VNet traffic always works |
| `0.0.0.0/0` | Internet | Everything else heads for the internet |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | None | Private ranges not in your VNet are dropped |

Two consequences: every subnet has a default route to the internet from the beginning, and traffic to private ranges outside your VNet is discarded by default. You override or extend these with a route table (UDRs). When routes conflict, the rule is: **UDR beats BGP beats system route**.

```hcl
resource "azurerm_route_table" "app" {
  name                = "rt-app"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name

  route {
    name           = "force-through-firewall"
    address_prefix = "0.0.0.0/0"
    next_hop_type  = "VirtualAppliance"
    next_hop_in_ip_address = "10.20.251.4"
  }
}
```

A single `0.0.0.0/0` UDR overrides the system route to the internet for the whole subnet — the intent when forcing traffic through a firewall, and a surprise when you aren't.

## Outbound Access: The Choice That Replaces the Internet Gateway

The default system route says traffic *may* head for the internet. Whether it actually gets out depends on the outbound method, in order of precedence:

1. **NAT Gateway** attached to the subnet — supersedes all others
2. **A public IP on the VM's NIC**
3. **A load balancer's outbound rules**
4. **Default outbound access** — an implicit Microsoft-owned IP you don't control

Default outbound access is the dangerous one. It can change, can't be allowlisted reliably, and Microsoft is moving new VNets to private subnets where it's off by default. Treat explicit outbound as the design:

```hcl
resource "azurerm_subnet" "app" {
  name                            = "snet-app"
  ...
  default_outbound_access_enabled = false  # private subnet
}
```

**NAT Gateway** is the recommended method for predictable outbound. It attaches to a subnet (not a public subnet like AWS), uses static public IPs, and provides outbound-only translation. One gateway can serve many subnets in the VNet.

```hcl
resource "azurerm_nat_gateway" "main" {
  name                    = "natgw-prod"
  location                = azurerm_resource_group.net.location
  resource_group_name     = azurerm_resource_group.net.name
  sku_name                = "Standard"
  idle_timeout_in_minutes = 10
}

resource "azurerm_subnet_nat_gateway_association" "app" {
  subnet_id      = azurerm_subnet.app.id
  nat_gateway_id = azurerm_nat_gateway.main.id
}
```

Note: a UDR sending `0.0.0.0/0` to a firewall changes the next hop before traffic reaches the internet path, so NAT Gateway only applies to traffic whose next hop is `Internet`.

## Troubleshooting Connectivity

Two commands answer most "why can't X reach Y" questions:

```bash
# What routes does this VM's NIC actually use?
az network nic show-effective-route-table \
  --resource-group rg-app --name vm-app-01-nic --output table

# Where does a specific destination go?
az network watcher show-next-hop \
  --resource-group rg-app --vm vm-app-01 \
  --source-ip 10.20.16.4 --dest-ip 8.8.8.8
```

Use effective routes and next-hop checks — not intent — to answer connectivity questions.

---

## Read the Full Article

The full post covers:

- Complete Terraform for VNet, subnets, GatewaySubnet, and the subnet plan layout
- AKS pod address exhaustion risk with traditional Azure CNI vs overlay networking
- Full system routes table and how BGP-learned routes from VPN/ExpressRoute fit in
- Dual-stack IPv6 configuration with ULA address ranges and how it differs from AWS
- Inbound reachability model (Standard SKU public IPs are closed until NSG allows it)
- NAT Gateway zone resilience considerations and SNAT port exhaustion at scale
- Full troubleshooting order for connectivity failures

**👉 [Azure VNet Fundamentals: Subnets, System Routes, and Why Outbound Access Is a Choice — Full Article](https://aloknecessary.in/blogs/azure-vnet-fundamentals-subnets-routing-nat-gateway/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=azure-vnet-fundamentals-subnets-routing-nat-gateway)**
