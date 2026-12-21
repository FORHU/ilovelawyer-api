#!/bin/sh
# Runs inside the LocalStack container on every start (mounted into /etc/localstack/init/ready.d).
# LocalStack keeps queues in memory only, so they're gone after a container restart, and the
# one-shot sqs-init service doesn't run again on its own. Keep the queue list in sync with
# create-queues.sh.
#
# The region has to match the API's (AWS_REGION in .env, and DEFAULT_REGION in docker-compose.yml):
# LocalStack keeps queues per region, and awslocal on its own creates them in us-east-1, where the
# API never looks. That left every queue "missing" after a plain container restart, so the API fell
# back to running jobs in memory, and a job lost to an API restart was never redelivered.
set -eu

REGION="${DEFAULT_REGION:-ap-southeast-1}"

for q in \
  document-extraction \
  citation-extraction \
  audio-overview \
  case-reconstruction-audio \
  ai-generation \
  message-persistence \
  client-chat-generation \
  intake-chat-generation \
  case-graph-promotion
do
  awslocal sqs create-queue --region "$REGION" --queue-name "$q" --output text
done

# graphify-events dead-letters to graphify-events-dlq after 5 failed receives (ilovelawyer-graphify's worker).
awslocal sqs create-queue --region "$REGION" --queue-name graphify-events-dlq --output text
awslocal sqs create-queue --region "$REGION" --queue-name graphify-events --output text   --attributes "{\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"arn:aws:sqs:${REGION}:000000000000:graphify-events-dlq\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"}"

# video-analysis dead-letters to video-analysis-dlq (VideoAnalysisQueue moves a job there itself
# after 5 attempts; maxReceiveCount 50 is only a safety net, as waits and busy re-checks count as receives too).
awslocal sqs create-queue --region "$REGION" --queue-name video-analysis-dlq --output text
awslocal sqs create-queue --region "$REGION" --queue-name video-analysis --output text   --attributes "{\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"arn:aws:sqs:${REGION}:000000000000:video-analysis-dlq\\\",\\\"maxReceiveCount\\\":\\\"50\\\"}\"}"
