# A second root the hosted platform ran: two for_each members and a bucket in
# a child module.
terraform {
  cloud {
    hostname     = "platform.example.com"
    organization = "example"

    workspaces {
      name = "data"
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

resource "aws_s3_bucket" "data" {
  for_each = toset(["raw", "curated"])
  bucket   = "hs-tg-cold-start-${each.key}"
}

module "archive" {
  source = "./modules/archive"
  name   = "hs-tg-cold-start-archive"
}
