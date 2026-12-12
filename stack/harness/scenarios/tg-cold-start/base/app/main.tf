# A root the hosted platform ran: its state was the workspace's, and it cannot
# be retrieved. A plain resource and two count members.
terraform {
  cloud {
    hostname     = "platform.example.com"
    organization = "example"

    workspaces {
      name = "app"
    }
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.67.0"
    }
  }
}

provider "aws" {
  region                      = "us-east-1"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  s3_use_path_style           = true
}

resource "aws_s3_bucket" "web" {
  bucket = "hs-tg-cold-start-web"
}

resource "aws_s3_bucket" "logs" {
  count  = 2
  bucket = "hs-tg-cold-start-logs-${count.index}"
}
