#!/bin/bash
set -euo pipefail
KEY_ID=0f6c8d5e-5c39-4c8e-9a3b-0da7f1a2b001
if ! awslocal kms describe-key --key-id alias/flows-connections >/dev/null 2>&1; then
  if [ -n "${LOCAL_KMS_KEY_MATERIAL:-}" ]; then
    awslocal kms create-key --description "flows connection vault" --tags "TagKey=_custom_id_,TagValue=${KEY_ID}" "TagKey=_custom_key_material_,TagValue=${LOCAL_KMS_KEY_MATERIAL}" >/dev/null
  else
    echo "flows: LOCAL_KMS_KEY_MATERIAL is not set; connections will not survive a LocalStack restart"
    KEY_ID=$(awslocal kms create-key --description "flows connection vault" --query KeyMetadata.KeyId --output text)
  fi
  awslocal kms create-alias --alias-name alias/flows-connections --target-key-id "$KEY_ID"
fi
awslocal s3 mb s3://flows-files >/dev/null 2>&1 || true
echo "flows: kms alias and s3 bucket ready"
