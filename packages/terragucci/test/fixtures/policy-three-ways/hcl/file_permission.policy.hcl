# hcl/file_permission.policy.hcl
policy {
  required_providers {
    local = {
      source  = "hashicorp/local"
      version = ">= 2.0.0"
    }
  }
}

resource_policy "local_file" "file_permission" {
  operations = ["create"]

  enforce {
    condition     = attrs.file_permission == "0600"
    error_message = "local_file must have file_permission \"0600\""
  }
}
