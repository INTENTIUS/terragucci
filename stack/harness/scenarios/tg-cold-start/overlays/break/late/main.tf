# BREAK: a third root the hosted platform ran, merged with its estate file and
# no pairs. Its bucket is live and untagged (stock.sh applied it), so its
# first plan creates it and the wave holds (tg-cold-start).
terraform {
  cloud {
    hostname     = "platform.example.com"
    organization = "example"

    workspaces {
      name = "late"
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

resource "aws_s3_bucket" "late" {
  bucket = "hs-tg-cold-start-late"
}
