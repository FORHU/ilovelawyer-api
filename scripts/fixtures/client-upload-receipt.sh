#!/usr/bin/env bash
# Run from the repository root after npm ci. Requires Docker and Node on this host.
set -euo pipefail
pg=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=fixture -e POSTGRES_DB=confirm305 pgvector/pgvector:pg16)
minio=''
cleanup() {
  docker stop "$pg" >/dev/null
  if [[ -n "$minio" ]]; then docker stop "$minio" >/dev/null; fi
}
trap cleanup EXIT
minio=$(MSYS_NO_PATHCONV=1 docker run -d --rm -p 127.0.0.1::9000 \
  -e MINIO_ROOT_USER=fixture305 -e MINIO_ROOT_PASSWORD=fixture305local \
  minio/minio:RELEASE.2025-09-07T16-13-09Z server /data)
pg_address=$(docker port "$pg" 5432/tcp)
s3_address=$(docker port "$minio" 9000/tcp)
export DATABASE_URL="postgresql://postgres:fixture@${pg_address}/confirm305"
export AWS_S3_ENDPOINT="http://${s3_address}" AWS_S3_BUCKET=confirm305
export AWS_ACCESS_KEY=fixture305 AWS_SECRET_ACCESS_KEY=fixture305local AWS_S3_REGION=us-east-1 AWS_REGION=us-east-1
export NODE_ENV=development CONFIRM_RECEIPT_FIXTURE=1
export ACCESS_TOKEN_SECRET=fixture305 REFRESH_TOKEN_SECRET=fixture305 FILE_TOKEN_SECRET=fixture305 OPENAI_API_KEY=fixture305
for _ in {1..60}; do
  if docker exec "$pg" pg_isready -U postgres -q && curl -fsS "$AWS_S3_ENDPOINT/minio/health/ready" >/dev/null; then break; fi
  sleep 1
done
docker run --rm --network "container:$minio" -e MC_HOST_fixture=http://fixture305:fixture305local@127.0.0.1:9000 \
  minio/mc:RELEASE.2025-08-13T08-35-41Z mb fixture/confirm305
npx --no-install prisma generate
npx --no-install prisma migrate deploy
npx --no-install prisma migrate status
npx --no-install mocha --require ts-node/register --timeout 30000 --exit \
  test/client-upload-receipt.spec.ts test/client-upload-integration.spec.ts \
  test/lawyer-upload.spec.ts test/document-upload-case-access.spec.ts
