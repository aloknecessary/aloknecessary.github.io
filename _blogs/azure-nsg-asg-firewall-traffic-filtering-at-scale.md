---
title: "NSGs, ASGs, and Azure Firewall: Traffic Filtering That Holds Up at Scale"
date: 2026-12-28
last_modified_at: 2026-12-28T13:54:28+05:30
author: Alok Ranjan Daftuar
description: "How to filter traffic in Azure: how an NSG evaluates rules and its default rules, application security groups, service tags and priority design, closing outbound and management ports, and where Azure Firewall takes over for FQDN filtering and central inspection."
excerpt: "A network security group does the job of both a security group and a NACL, which is why it's easy to misuse. Azure's filtering story is two layers, NSGs for distributed Layer 4 rules and Azure Firewall for centralised, application-aware control, and the design question is what each one owns."
keywords: "azure nsg, application security groups, azure firewall, service tags, firewall policy, azure bastion, nsg vs azure firewall, azure network security, azure networking terraform"
twitter_card: "summary_large_image"
categories:
  - cloud
  - networking
tags: [nsg, asg, azure-firewall, service-tags, network-security, firewall-policy, azure, terraform]
subcategory: networking
series: "Azure Network Architecture"
series_order: 2
---

The first translation people make is "an NSG is a security group". It's close enough to be useful and wrong in the ways that matter. A network security group is stateful, like an AWS security group, but it also supports **deny rules** and evaluates rules by **priority**, like a NACL. It attaches to a **subnet, a network interface, or both**. And it sits beside a second, separate filtering product, Azure Firewall, which handles what an NSG structurally can't: filtering by domain name, inspecting traffic centrally, and applying threat intelligence.

This article covers both layers and how to divide the work between them. It builds on [Azure VNet Fundamentals](/blogs/azure-vnet-fundamentals-subnets-routing-nat-gateway/), in particular the routing model and the dedicated firewall subnet, and it parallels the [AWS security group and NACL article](/blogs/aws-security-group-nacl-design-patterns-at-scale/), whose patterns carry over with different mechanics. This is design reasoning from how the services behave, not a record of one deployment.

## How the pieces map from AWS

| Need | AWS | Azure |
| --- | --- | --- |
| Stateful per-workload rules | Security group | NSG (at NIC or subnet) |
| Subnet-level rules with explicit deny | NACL (stateless) | NSG (stateful, with deny) |
| Reference a group of workloads | Security group reference | Application security group (ASG) |
| Named sets of Azure service IPs | AWS-managed prefix lists | Service tags |
| Central L7, FQDN filtering, IDPS | Network Firewall / third party | Azure Firewall |

The key consequence: Azure has no stateless filter. An NSG is always stateful, so the return-traffic rules and ephemeral-port bookkeeping that NACLs require simply don't exist here.

## How an NSG evaluates traffic

An NSG holds a list of rules, each with a **priority between 100 and 4096**, a direction, an action (allow or deny), and a match on source, source port, destination, destination port, and protocol. Rules are processed in priority order, lowest number first, and the **first match wins**. Because the filter is stateful, a rule allowing an inbound connection implicitly allows its replies.

Every NSG also contains default rules you can't delete but can override with a lower-numbered rule:

| Direction | Default rule | Priority | Effect |
| --- | --- | --- | --- |
| Inbound | AllowVnetInBound | 65000 | Allow from `VirtualNetwork` |
| Inbound | AllowAzureLoadBalancerInBound | 65001 | Allow load balancer probes |
| Inbound | DenyAllInBound | 65500 | Deny everything else |
| Outbound | AllowVnetOutBound | 65000 | Allow to `VirtualNetwork` |
| Outbound | AllowInternetOutBound | 65001 | Allow to `Internet` |
| Outbound | DenyAllOutBound | 65500 | Deny everything else |

Two details in that table cause real incidents.

**`VirtualNetwork` is broader than your VNet.** The service tag covers the VNet's own address space, but also the address spaces of any **peered VNets**, any on-premises ranges connected through a gateway, and prefixes you've referenced in user-defined routes. So the default `AllowVnetInBound` rule quietly admits traffic from every connected network. Anyone assuming that rule means "same VNet only" has a larger trust boundary than they think.

**Outbound is open by default.** `AllowInternetOutBound` means a workload with an outbound path can reach the internet unless you override it.

### Two attachment points, evaluated in sequence

An NSG can be associated with a subnet, with a NIC, or both, and when both exist, traffic must pass both. For inbound traffic the subnet NSG is evaluated first, then the NIC NSG. For outbound traffic the order reverses: NIC first, then subnet. A deny at either level blocks the traffic. That sequencing makes "it's allowed in the subnet NSG but still blocked" a recurring puzzle, and it's the reason to settle on one attachment level.

## Pattern 1: attach NSGs to subnets

Associate NSGs with **subnets**, not individual NICs, as the default. Subnet-level NSGs match how you already think about tiers, they apply automatically to anything deployed later, and they avoid the two-layer evaluation described above. Reserve NIC-level NSGs for genuine one-off exceptions, and document them, since a rule hiding on a NIC is invisible when someone reviews the subnet.

```hcl
resource "azurerm_network_security_group" "app" {
  name                = "nsg-app"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
}

resource "azurerm_subnet_network_security_group_association" "app" {
  subnet_id                 = azurerm_subnet.app.id
  network_security_group_id = azurerm_network_security_group.app.id
}
```

Define rules as separate `azurerm_network_security_rule` resources, consistently, rather than mixing inline rule blocks with standalone resources on the same NSG, which makes Terraform fight itself over the rule list.

## Pattern 2: application security groups instead of IP ranges

The most valuable habit is expressing rules in terms of *workload roles*, not addresses. An **application security group (ASG)** is a label you attach to network interfaces, and rules can use ASGs as source and destination. A rule that says "allow 8080 from `asg-web` to `asg-app`" follows the VMs, not their IPs, so re-addressing a subnet or scaling out needs no rule changes.

```text
Internet ──443──▶ [asg-web] ──8080──▶ [asg-app] ──1433──▶ [asg-data]
```

```hcl
resource "azurerm_application_security_group" "web" {
  name                = "asg-web"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
}

resource "azurerm_application_security_group" "app" {
  name                = "asg-app"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
}

resource "azurerm_network_interface_application_security_group_association" "app_vm" {
  network_interface_id          = azurerm_network_interface.app_vm.id
  application_security_group_id = azurerm_application_security_group.app.id
}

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

The limit to design around: **ASGs are scoped to a single VNet.** The interfaces in an ASG must all be in the same virtual network, so an ASG can't express "the app tier in the peered VNet". Cross-VNet NSG rules fall back to address prefixes, so a stable, documented address plan per VNet is what keeps those rules readable. (Azure Firewall has its own reusable address sets, called IP groups, but NSG rules can't reference them.) This is the same shape of limit the AWS series described for security group references across Transit Gateway.

## Pattern 3: service tags for Azure's own endpoints

When a rule needs to name an Azure service, such as storage, SQL, or Azure Monitor, use a **service tag** instead of an IP list. A service tag is a Microsoft-maintained group of address prefixes for a service, updated automatically as the underlying ranges change. Many have regional variants such as `Storage.EastUS`, which narrows the rule to one region.

```hcl
resource "azurerm_network_security_rule" "app_to_storage" {
  name                        = "allow-https-to-storage"
  priority                    = 500
  direction                   = "Outbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = "443"
  source_address_prefix       = "*"
  destination_address_prefix  = "Storage.EastUS"
  resource_group_name         = azurerm_resource_group.net.name
  network_security_group_name = azurerm_network_security_group.app.name
}
```

## Pattern 4: close outbound, and plan your priority space

Because outbound is open by default, sensitive tiers should override it explicitly: allow the specific destinations needed, then deny `Internet` at a low-priority number that still sits above the 65001 default.

```hcl
resource "azurerm_network_security_rule" "deny_internet_out" {
  name                        = "deny-internet-outbound"
  priority                    = 4000
  direction                   = "Outbound"
  access                      = "Deny"
  protocol                    = "*"
  source_port_range           = "*"
  destination_port_range      = "*"
  source_address_prefix       = "*"
  destination_address_prefix  = "Internet"
  resource_group_name         = azurerm_resource_group.net.name
  network_security_group_name = azurerm_network_security_group.app.name
}
```

Since order decides outcomes, agree on priority **bands** before the rules multiply. For example: 100 to 499 for baseline rules applied everywhere, 500 to 3999 for tier-specific allows, and 4000 to 4096 for explicit denies. Leave gaps of ten or more between rules, so a later rule can slot in without renumbering. A convention written down once beats forty NSGs with forty different numbering schemes.

## Pattern 5: no inbound management ports

Open RDP or SSH to the internet is the classic long-lived mistake. The cleaner design has no inbound management rule at all. **Azure Bastion** gives browser-based or native-client RDP and SSH over TLS from the portal, with no public IP on the VM, deployed into its own `AzureBastionSubnet`. Just-in-time VM access in Microsoft Defender for Cloud is the alternative where Bastion doesn't fit: it keeps management ports closed and opens them for a limited time on request. Both turn "who can administer this VM" into an identity and audit question rather than a list of allowed source IPs. The Bastion subnet's own NSG has specific required rules, so check current documentation before adding one.

## Where an NSG stops, and Azure Firewall starts

NSGs match on addresses, ports, protocols, and tags. They can't filter by domain name, can't inspect application-layer content, and don't give you one place to see and control traffic across many VNets. Azure Firewall is a managed, stateful firewall that does. The usual split:

| Capability | NSG | Azure Firewall |
| --- | --- | --- |
| Scope | Per subnet or NIC (distributed) | Central, in a hub or per VNet |
| Layers | 3 and 4 | 3 to 7 |
| Match by FQDN | No | Yes (application rules) |
| Threat intelligence, IDPS, TLS inspection | No | Yes (Premium for IDPS and TLS inspection) |
| Cost | Free | Hourly plus per-GB processed |
| Best for | Micro-segmentation between tiers | Egress control, east-west inspection, central logging |

The two work together, not as alternatives. NSGs segment *within* a VNet, tier to tier. The firewall controls what crosses boundaries: outbound to the internet, traffic between spokes, and traffic to and from on-premises.

### Deploying it

The firewall lives in the dedicated `AzureFirewallSubnet` from the earlier article, with at least a `/26`, and takes a Standard-SKU public IP. Manage rules through a **firewall policy**, a separate resource that can be attached to one or many firewalls and layered through inheritance, so a central team defines a base policy and others extend it.

```hcl
resource "azurerm_firewall_policy" "main" {
  name                = "afwp-prod"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
  sku                 = "Standard"
}

resource "azurerm_firewall" "main" {
  name                = "afw-hub"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name
  sku_name            = "AZFW_VNet"
  sku_tier            = "Standard"
  firewall_policy_id  = azurerm_firewall_policy.main.id

  ip_configuration {
    name                 = "ipconfig"
    subnet_id            = azurerm_subnet.firewall.id   # AzureFirewallSubnet
    public_ip_address_id = azurerm_public_ip.firewall.id
  }
}
```

### Rules: collection groups, collections, rules

Policy rules are organised as **rule collection groups**, which contain **rule collections**, which contain rules. Processing follows a fixed order by rule type: **DNAT rules first, then network rules, then application rules**, and within each type by priority. Traffic matching nothing is denied. Application rules are where the firewall earns its keep, since they filter outbound HTTP(S) by fully qualified domain name:

```hcl
resource "azurerm_firewall_policy_rule_collection_group" "egress" {
  name               = "rcg-egress"
  firewall_policy_id = azurerm_firewall_policy.main.id
  priority           = 200

  application_rule_collection {
    name     = "allow-approved-fqdns"
    priority = 100
    action   = "Allow"

    rule {
      name = "package-repositories"
      protocols {
        type = "Https"
        port = 443
      }
      source_addresses  = ["10.20.16.0/20"]
      destination_fqdns = ["*.ubuntu.com", "packages.microsoft.com"]
    }
  }
}
```

An allowlist of destination domains is a control NSGs can't express at all, and it's the main reason teams add a firewall for egress.

### Sending traffic through it

A firewall only filters traffic that reaches it. Spoke subnets get there through a user-defined route whose next hop is the firewall's private IP:

```hcl
resource "azurerm_route_table" "spoke_via_firewall" {
  name                = "rt-spoke-via-firewall"
  location            = azurerm_resource_group.net.location
  resource_group_name = azurerm_resource_group.net.name

  route {
    name                   = "default-via-firewall"
    address_prefix         = "0.0.0.0/0"
    next_hop_type          = "VirtualAppliance"
    next_hop_in_ip_address = azurerm_firewall.main.ip_configuration[0].private_ip_address
  }
}
```

Recall the interaction from the VNet article: a default-route UDR changes the next hop before traffic reaches the internet path, so a NAT Gateway on that subnet is bypassed. The firewall's own public IP then provides the outbound address. At scale, outbound port exhaustion on the firewall's public IPs is a known limit, and associating a NAT Gateway with the firewall subnet is one documented way to add capacity; check the current guidance for your SKU. Also watch for **asymmetric routing**: if return traffic takes a different path than the request, the stateful firewall drops it, so any route that bypasses the firewall in one direction needs its mirror image.

On cost, a firewall is a billed, always-on resource with an hourly charge plus per-GB processing, and a Basic SKU exists for smaller needs. A single shared firewall in a hub is usually far cheaper than one per VNet, which is a point in favour of the hub design.

## Enforcing a baseline

Rules that depend on every team following a convention won't hold. Several controls work at different layers:

- **Azure Policy** can audit or deny non-compliant configurations, such as subnets without an NSG or NSGs that allow management ports from the internet. Built-in definitions exist for many of these; check the current names.
- **Microsoft Defender for Cloud** surfaces recommendations about open management ports and over-permissive rules.
- **Security admin rules in Azure Virtual Network Manager** are evaluated *before* NSG rules and can't be overridden by workload owners, which makes them the right tool for organisation-wide must-haves.

To find problems already in place, a quick query lists inbound allow rules open to the whole internet on one NSG:

```bash
az network nsg rule list \
  --resource-group rg-network-prod --nsg-name nsg-app \
  --query "[?access=='Allow' && direction=='Inbound' && (sourceAddressPrefix=='*' || sourceAddressPrefix=='Internet')].{Name:name,Port:destinationPortRange,Priority:priority}" \
  --output table
```

Repeat it across your NSGs, or use Azure Resource Graph for a subscription-wide view.

## Debugging: what the platform actually decided

When traffic is blocked, check what's effective, not what you intended. **Effective security rules** merge the subnet and NIC NSGs for a given interface, and **IP flow verify** tells you which specific rule allows or denies a given flow:

```bash
az network nic list-effective-nsg \
  --resource-group rg-app --name vm-app-01-nic

az network watcher test-ip-flow \
  --resource-group rg-app --vm vm-app-01 \
  --direction Inbound --protocol TCP \
  --local 10.20.16.4:8080 --remote 10.20.1.5:50000
```

For a firewall, the diagnostic logs show what it allowed and denied. In Log Analytics, a query for the most-denied destinations quickly shows a missing allow rule (table names depend on whether you use resource-specific or legacy log mode):

```kusto
AZFWApplicationRule
| where Action == "Deny"
| summarize Hits = count() by Fqdn, SourceIp
| top 20 by Hits
```

For traffic history, note that NSG flow logs retire on 30 September 2027 and can no longer be newly created, so use virtual network flow logs for any new logging.

## Checklist

1. Attach NSGs to subnets; use NIC-level NSGs only for documented exceptions.
2. Express tier rules with ASGs, and remember ASGs don't cross VNets.
3. Use service tags, ideally regional ones, for Azure service destinations.
4. Close outbound on sensitive tiers, and agree on priority bands up front.
5. Have no inbound RDP or SSH; use Bastion or just-in-time access.
6. Know that `VirtualNetwork` includes peered and on-premises ranges.
7. Use Azure Firewall for FQDN egress control and central inspection, with UDRs sending traffic to it and no asymmetric paths.
8. Enforce the baseline with Policy and organisation-wide admin rules, and audit regularly.

> 📌 **Key Takeaway**: An NSG is a stateful, priority-ordered filter that covers both the security group and NACL roles, so keep it simple: attach to subnets, write rules against application security groups and service tags, close outbound where it matters, and remember the default `VirtualNetwork` tag reaches peered and on-premises networks. Add Azure Firewall for what NSGs can't do, namely FQDN filtering, central inspection, and threat intelligence, and route traffic to it explicitly. NSGs segment inside a network; the firewall controls what crosses its edges.
