#!/bin/sh
# Private bucket for uploads, public-read bucket for processed posters.
cat > /tmp/s3.json <<JSON
{"identities": [
  {"name": "app", "credentials": [{"accessKey": "app", "secretKey": "$S3_SECRET_KEY"}], "actions": ["Admin", "Read", "Write", "List"]},
  {"name": "anonymous", "actions": ["Read:posters"]}
]}
JSON
exec weed server -dir=/data -ip=storage -ip.bind=0.0.0.0 -s3 -s3.config=/tmp/s3.json -master.volumeSizeLimitMB=64
