-- chat-wonder-v2-api's Amazon Bedrock backup (used when OpenAI is out of credits) reports its
-- calls as "bedrock/<Bedrock model id>". Give them a provider of their own instead of OPENAI.
-- Postgres requires ALTER TYPE ... ADD VALUE to not be used in the same transaction that adds
-- it; nothing else in this migration references 'BEDROCK', so it's safe in one transaction.
-- AlterEnum
ALTER TYPE "LlmProvider" ADD VALUE 'BEDROCK';
