# main.tf
provider "local" {}

resource "local_file" "key" {
  filename        = "${path.module}/key.txt"
  content         = "not a secret"
  file_permission = "0644"
}
