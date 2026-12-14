#!/bin/sh
set -eu

ENDPOINT="http://localstack:4566"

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
  echo "Creating queue: $q"
  aws --endpoint-url="$ENDPOINT" sqs create-queue --queue-name "$q" --output text
done

# graphify-events dead-letters to graphify-events-dlq after 5 failed receives (ilovelawyer-graphify's worker).
REGION="${AWS_DEFAULT_REGION:-ap-southeast-1}"
echo "Creating queue: graphify-events-dlq"
aws --endpoint-url="$ENDPOINT" sqs create-queue --queue-name graphify-events-dlq --output text
echo "Creating queue: graphify-events"
aws --endpoint-url="$ENDPOINT" sqs create-queue --queue-name graphify-events --output text   --attributes "{\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"arn:aws:sqs:${REGION}:000000000000:graphify-events-dlq\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"}"

echo "All queues ready."
