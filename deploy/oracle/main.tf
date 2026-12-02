# JobScanr web app on an Oracle Cloud Always Free server: network, firewall rules, the server, and a first-boot
# script (cloud-init.sh) that installs Node, builds the app, runs it under systemd, and serves it over HTTPS with
# Caddy at <duckdns_name>.duckdns.org. Run it in OCI Resource Manager (see docs/deploy_oracle.md).

terraform {
  required_version = ">= 1.2"
  required_providers {
    oci = {
      source = "oracle/oci"
    }
  }
}

provider "oci" {
  region = var.region
}

# Filled in by Resource Manager.
variable "tenancy_ocid" {
  type = string
}
variable "compartment_ocid" {
  type = string
}
variable "region" {
  type = string
}

variable "ssh_public_key" {
  type        = string
  description = "Your SSH public key (the contents of a .pub file), to log in as ubuntu@<public IP>."
}

variable "shape" {
  type        = string
  default     = "VM.Standard.A1.Flex"
  description = "VM.Standard.A1.Flex (ARM). If it is out of capacity, VM.Standard.E2.1.Micro (1 GB) also runs the app."
}
variable "ocpus" {
  type    = number
  default = 1
}
variable "memory_gb" {
  type    = number
  default = 6
}
variable "image_ocid" {
  type        = string
  default     = ""
  description = "Optional: the OCID of the Ubuntu 24.04 image to use (from the console's image list). Empty: the newest one is looked up."
}
variable "availability_domain_number" {
  type        = number
  default     = 1
  description = "1, 2 or 3. Try another one when the shape is out of capacity."
}

variable "duckdns_name" {
  type        = string
  description = "The DuckDNS subdomain, without .duckdns.org."
  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.duckdns_name))
    error_message = "Only the name, e.g. jobscanr-you (lowercase letters, digits, dashes)."
  }
}
variable "duckdns_token" {
  type        = string
  sensitive   = true
  description = "The token shown on duckdns.org after you sign in."
  validation {
    condition     = can(regex("^[0-9a-f-]{36}$", var.duckdns_token))
    error_message = "The DuckDNS token is a 36-character id like 1a2b3c4d-...."
  }
}

variable "supabase_url" {
  type        = string
  description = "https://<project-ref>.supabase.co"
  validation {
    condition     = can(regex("^https://[a-z0-9]+\\.supabase\\.co$", var.supabase_url))
    error_message = "Expected https://<project-ref>.supabase.co"
  }
}
variable "supabase_anon_key" {
  type        = string
  description = "Supabase anon (public) key. Never the service-role key."
  validation {
    condition     = can(regex("^[A-Za-z0-9._-]+$", var.supabase_anon_key))
    error_message = "That does not look like a Supabase key."
  }
}

variable "repo_url" {
  type    = string
  default = "https://github.com/ghimpumihai/JobScanr.git"
  validation {
    condition     = can(regex("^https://[A-Za-z0-9./_-]+$", var.repo_url))
    error_message = "An https clone URL."
  }
}
variable "repo_branch" {
  type    = string
  default = "main"
  validation {
    condition     = can(regex("^[A-Za-z0-9._/-]+$", var.repo_branch))
    error_message = "A branch name."
  }
}
variable "github_token" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Only for a private repository: a fine-grained token with read-only Contents access to it."
  validation {
    condition     = can(regex("^[A-Za-z0-9_]*$", var.github_token))
    error_message = "A GitHub token has only letters, digits and underscores."
  }
}

# ---------- network: one public subnet, SSH/HTTP/HTTPS in, everything out ----------

resource "oci_core_vcn" "main" {
  compartment_id = var.compartment_ocid
  cidr_blocks    = ["10.0.0.0/16"]
  display_name   = "jobscanr-vcn"
  dns_label      = "jobscanr"
}

resource "oci_core_internet_gateway" "main" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.main.id
  display_name   = "jobscanr-igw"
}

resource "oci_core_route_table" "public" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.main.id
  display_name   = "jobscanr-public-routes"
  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.main.id
  }
}

resource "oci_core_security_list" "web" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.main.id
  display_name   = "jobscanr-web"

  egress_security_rules {
    destination = "0.0.0.0/0"
    protocol    = "all"
  }

  # 22: SSH. 80: Let's Encrypt's check and the redirect to HTTPS. 443: the app. Port 3000 stays closed.
  dynamic "ingress_security_rules" {
    for_each = [22, 80, 443]
    content {
      source   = "0.0.0.0/0"
      protocol = "6" # TCP
      tcp_options {
        min = ingress_security_rules.value
        max = ingress_security_rules.value
      }
    }
  }

  # Path MTU discovery.
  ingress_security_rules {
    source   = "0.0.0.0/0"
    protocol = "1" # ICMP
    icmp_options {
      type = 3
      code = 4
    }
  }
}

resource "oci_core_subnet" "public" {
  compartment_id             = var.compartment_ocid
  vcn_id                     = oci_core_vcn.main.id
  cidr_block                 = "10.0.0.0/24"
  display_name               = "jobscanr-public"
  dns_label                  = "public"
  route_table_id             = oci_core_route_table.public.id
  security_list_ids          = [oci_core_security_list.web.id]
  prohibit_public_ip_on_vnic = false
}

# ---------- the server ----------

data "oci_identity_availability_domains" "all" {
  compartment_id = var.tenancy_ocid
}

# The newest standard (not Minimal) Ubuntu 24.04 image built for the chosen shape (ARM or x86).
data "oci_core_images" "ubuntu" {
  compartment_id           = var.compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
  filter {
    name   = "display_name"
    values = ["^Canonical-Ubuntu-24\\.04-(aarch64-)?[0-9]{4}\\."]
    regex  = true
  }
}

resource "oci_core_instance" "web" {
  compartment_id      = var.compartment_ocid
  availability_domain = data.oci_identity_availability_domains.all.availability_domains[var.availability_domain_number - 1].name
  display_name        = "jobscanr-web"
  shape               = var.shape

  dynamic "shape_config" {
    for_each = length(regexall("Flex$", var.shape)) > 0 ? [1] : []
    content {
      ocpus         = var.ocpus
      memory_in_gbs = var.memory_gb
    }
  }

  create_vnic_details {
    subnet_id        = oci_core_subnet.public.id
    assign_public_ip = true
    display_name     = "jobscanr"
  }

  source_details {
    source_type             = "image"
    source_id               = var.image_ocid != "" ? var.image_ocid : data.oci_core_images.ubuntu.images[0].id
    boot_volume_size_in_gbs = 50 # Always Free includes 200 GB of block storage
  }

  metadata = {
    ssh_authorized_keys = trimspace(var.ssh_public_key)
    user_data = base64encode(templatefile("${path.module}/cloud-init.sh", {
      duckdns_name      = var.duckdns_name
      duckdns_token     = var.duckdns_token
      supabase_url      = var.supabase_url
      supabase_anon_key = var.supabase_anon_key
      repo_url          = var.repo_url
      repo_branch       = var.repo_branch
      github_token      = var.github_token
    }))
  }

  # A changed first-boot script would otherwise replace the server (and its public IP) on the next apply.
  lifecycle {
    ignore_changes = [metadata, source_details]
  }
}

output "image" {
  value = var.image_ocid != "" ? var.image_ocid : data.oci_core_images.ubuntu.images[0].display_name
}
output "public_ip" {
  value = oci_core_instance.web.public_ip
}
output "url" {
  value = "https://${var.duckdns_name}.duckdns.org"
}
output "ssh" {
  value = "ssh ubuntu@${oci_core_instance.web.public_ip}"
}
output "setup_log" {
  value = "First-boot setup takes about 5-10 minutes. Follow it with: ssh ubuntu@${oci_core_instance.web.public_ip} 'sudo tail -f /var/log/cloud-init-output.log'"
}
