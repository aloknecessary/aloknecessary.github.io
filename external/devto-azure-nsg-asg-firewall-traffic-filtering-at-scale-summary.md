---
title: "NSGs, ASGs, and Azure Firewall: Traffic Filtering That Holds Up at Scale"
published: false
description: A network security group does the job of both an AWS security group and a NACL. How NSGs evaluate rules, how to design with ASGs and service tags, and where Azure Firewall takes over.
tags: azure, networking, security, terraform
canonical_url: https://aloknecessary.in/blogs/azure-nsg-asg-firewall-traffic-filtering-at-scale/
cover_image:
cover_image_prompt: >
  A dark, cinematic tech illustration of two layers of network filtering: an outer ring of small glowing gates distributed around clusters of nodes, representing per-subnet security groups, and a single larger central gateway inspecting traffic that crosses between the clusters, representing a central firewall. Thin luminous lines pass through the small gates and converge on the central gateway. No humans, no hands, no text. Deep dark background (#0d1117), neon accent colors (electric blue, violet, soft cyan). Wide banner format, 16:9 aspect ratio. Flat-meets-glow aesthetic, suitable for a technical blog header.
---

The first translation people make is "an NSG is a security group". It's close enough to be useful and wrong in the ways that matter. A network security group is stateful, like an AWS security group, but it also supports **deny rules** and evaluates rules by **priority**, like a NACL. It attaches to a subnet, a network interface, or both. And it sits beside a second, separate product, Azure Firewall, which handles what an NSG structurally can't: filtering by domain name, inspecting traffic centrally, and applying threat intelligence.

This article covers both layers and how to divide the work between them. It is design reasoning from how the services behave, not a record of one deployment.

---

## How an NSG Evaluates Traffic

An NSG holds a list of rules, each with a **priority between 100 and 4096**, a direction, an action (allow or deny), and a match on source, destination, port and protocol. Rules are processed lowest number first and the **first match wins**. The filter is stateful, so a rule allowing an inbound connection implicitly allows its replies. That means the return-traffic and ephemeral-port bookkeeping that NACLs require doesn't exist here.

Every NSG also carries default rules you can't delete but can override with a lower-numbered rule. Two of them cause real incidents:

- **`VirtualNetwork` is broader than your VNet.** The tag covers the VNet's own address space, but also peered VNets, on-premises ranges connected through a gateway, and prefixes in user-defined routes. The default `AllowVnetInBound` rule therefore admits traffic from every connected network.
- **Outbound is open by default.** `AllowInternetOutBound` lets a workload with an outbound path reach the internet unless you override it.

When an NSG is on both a subnet and a NIC, traffic must pass both: subnet first for inbound, NIC first for outbound. That's why the default is to attach NSGs to **subnets** and keep NIC-level NSGs for documented exceptions.

---

## Application Security Groups Instead of IP Ranges

Express rules in terms of workload roles, not addresses. An **application security group (ASG)** is a label attached to network interfaces, and a rule that says "allow 8080 from `asg-web` to `asg-app`" follows the VMs rather than their IPs:

```text
Internet ──443──▶ [asg-web] ──8080──▶ [asg-app] ──1433──▶ [asg-data]
```

```hcl
resource "azurerm_network_security_rule" "app_from_web" {
  name                                       = "allow-8080-from-web"
  priority                                   = 500
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "8080"
  source_application_security_group_ids      = [azurerm_application_security_group.web.id]
  destination_application_security_group_ids = [azurerm_application_security_group.app.id]
  resource_group_name                        = azurerm_resource_group.net.name
  network_security_group_name                = azurerm_network_security_group.app.name
}
```

The limit to design around: **ASGs are scoped to a single VNet.** An ASG can't express "the app tier in the peered VNet", so cross-VNet rules fall back to address prefixes, and a stable address plan per VNet keeps them readable.

---

## Service Tags, Closed Outbound, and Priority Bands

When a rule needs to name an Azure service such as storage, SQL or Azure Monitor, use a **service tag**. It is a Microsoft-maintained group of address prefixes that updates itself, and many have regional variants such as `Storage.EastUS`.

Because outbound is open by default, sensitive tiers should allow the specific destinations they need and then deny `Internet` at a priority that still sits above the 65001 default.

Since order decides outcomes, agree on priority **bands** before the rules multiply. For example: 100 to 499 for baseline rules applied everywhere, 500 to 3999 for tier-specific allows, 4000 to 4096 for explicit denies, with gaps of ten or more so a later rule can slot in without renumbering.

For management access, the cleaner design has no inbound RDP or SSH rule at all. **Azure Bastion** gives browser or native-client access over TLS with no public IP on the VM, and just-in-time access in Defender for Cloud is the alternative where Bastion doesn't fit.

---

## Where an NSG Stops and Azure Firewall Starts

NSGs match on addresses, ports, protocols and tags. They can't filter by domain name, inspect application-layer content, or give you one place to see traffic across many VNets.

| Capability | NSG | Azure Firewall |
| --- | --- | --- |
| Scope | Per subnet or NIC (distributed) | Central, in a hub or per VNet |
| Layers | 3 and 4 | 3 to 7 |
| Match by FQDN | No | Yes (application rules) |
| Threat intelligence, IDPS, TLS inspection | No | Yes (Premium for IDPS and TLS inspection) |
| Cost | Free | Hourly plus per-GB processed |
| Best for | Micro-segmentation between tiers | Egress control, east-west inspection, central logging |

The two work together. NSGs segment *within* a VNet, tier to tier. The firewall controls what crosses boundaries: outbound to the internet, traffic between spokes, and traffic to and from on-premises. Rules in a firewall policy are processed DNAT first, then network, then application rules, and an allowlist of destination domains is a control NSGs can't express at all.

A firewall only filters traffic that reaches it. Spoke subnets get there through a user-defined route to the firewall's private IP, and a default-route UDR bypasses any NAT Gateway on that subnet. Watch for **asymmetric routing** too: if return traffic takes a different path than the request, the stateful firewall drops it.

---

## Debugging What the Platform Actually Decided

When traffic is blocked, check what's *effective*, not what you intended. Effective security rules merge the subnet and NIC NSGs for an interface, and IP flow verify names the exact rule that allows or denies a flow:

```bash
az network watcher test-ip-flow \
  --resource-group rg-app --vm vm-app-01 \
  --direction Inbound --protocol TCP \
  --local 10.20.16.4:8080 --remote 10.20.1.5:50000
```

For traffic history, note that NSG flow logs retire on 30 September 2027 and can no longer be newly created, so use virtual network flow logs for any new logging.

---

## Read the Full Article

The full post covers:

- The AWS-to-Azure mapping table, and the full default-rule table with priorities
- Complete Terraform for subnet associations, ASGs, service-tag rules, the outbound deny, the firewall policy, the firewall and the UDR
- Firewall rule collection groups with an FQDN allowlist, and outbound port exhaustion at scale
- Baseline enforcement with Azure Policy, Defender for Cloud and security admin rules in Virtual Network Manager
- Auditing queries for open inbound rules, and a Log Analytics query for the most-denied destinations
- An eight-point checklist

**👉 [NSGs, ASGs, and Azure Firewall: Traffic Filtering That Holds Up at Scale — Full Article](https://aloknecessary.in/blogs/azure-nsg-asg-firewall-traffic-filtering-at-scale/?utm_source=devto&utm_medium=referral&utm_campaign=blog_syndication&utm_content=azure-nsg-asg-firewall-traffic-filtering-at-scale)**
