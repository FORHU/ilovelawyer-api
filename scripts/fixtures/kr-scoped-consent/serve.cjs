// Disposable loopback services from compose.yaml. Start from the repository root.
const { randomBytes, createHash } = require("node:crypto");
const { join } = require("node:path");
const {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
} = require("node:fs");
const port = Number(process.env.KR1111_FIXTURE_PORT || 48811);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error("Invalid local fixture port");
const origin = `http://127.0.0.1:${port}`;
const defaultOutput = join(process.cwd(), "reports", "kr1111");
const output = port === 48811 ? defaultOutput : `${defaultOutput}-${port}`;
mkdirSync(defaultOutput, { recursive: true });
mkdirSync(output, { recursive: true });
const secretPath = join(defaultOutput, "keys.json");
if (!existsSync(secretPath))
  writeFileSync(
    secretPath,
    JSON.stringify(
      Object.fromEntries(
        [
          "FIELD_ENCRYPTION_KEY",
          "ACCESS_TOKEN_SECRET",
          "REFRESH_TOKEN_SECRET",
          "FILE_TOKEN_SECRET",
          "SECRET_KEY",
        ].map((k) => [k, randomBytes(32).toString("hex")]),
      ),
    ),
  );
const ports = [48753, 48754, 48812, 48813, 3000, 3001, 3002, 3100, 3101];
const origins = ports.flatMap((p) =>
  [
    "localhost",
    "127.0.0.1",
    "kr-client.ilovelawyer.localhost",
    "kr.localhost",
    "uk-client.ilovelawyer.localhost",
    "ph-client.ilovelawyer.localhost",
  ].map((h) => `http://${h}:${p}`),
);
Object.assign(process.env, JSON.parse(readFileSync(secretPath)), {
  DATABASE_URL: "postgresql://postgres:fixture1111@127.0.0.1:15491/kr1111",
  REDIS_URL: "redis://127.0.0.1:16381",
  NODE_ENV: "development",
  OPENAI_API_KEY: "synthetic",
  AWS_REGION: "us-east-1",
  AWS_S3_REGION: "us-east-1",
  AWS_S3_ENDPOINT: "http://127.0.0.1:19261",
  AWS_ACCESS_KEY_ID: "fixture1111",
  AWS_ACCESS_KEY: "fixture1111",
  AWS_SECRET_ACCESS_KEY: "fixture1111-local",
  AWS_S3_BUCKET: "kr1111",
  MAILER_TRANSPORT_HOST: "127.0.0.1",
  MAILER_TRANSPORT_PORT: "1026",
  DOCUMENT_EXTRACTION_IN_API: "false",
  FIELD_ENCRYPTION_ENABLED: "true",
  CLIENT_URL: origins.join(","),
  KR_UPFRONT_CONSENT_ENABLED: process.argv.includes("--off") ? "false" : "true",
});
require("ts-node/register/transpile-only");
const prisma = require("../../../src/lib/prisma").default;
const aws = require("@aws-sdk/client-s3");
const s3 = new aws.S3Client({
  region: "us-east-1",
  endpoint: process.env.AWS_S3_ENDPOINT,
  forcePathStyle: true,
});
const Bucket = "kr1111";
const manifestFile = join(output, "fixture.json");
async function seed(laneName, target = manifestFile) {
  const bcrypt = require("bcrypt");
  const svc = require("../../../src/services/client-case.service").default;
  const manifest = { url: origin, accounts: {}, lanes: {} };
  await s3.send(new aws.CreateBucketCommand({ Bucket })).catch((e) => {
    if (e.name !== "BucketAlreadyOwnedByYou") throw e;
  });
  await s3.send(
    new aws.PutBucketVersioningCommand({
      Bucket,
      VersioningConfiguration: { Status: "Enabled" },
    }),
  );
  const suffix = randomBytes(4).toString("hex");
  const password = randomBytes(16).toString("hex");
  const hash = await bcrypt.hash(password, 10);
  for (const code of laneName ? ["KR"] : ["KR", "UK", "PH"]) {
    const tenant = await prisma.tenant.upsert({
      where: { code },
      create: { code, name: code },
      update: {},
    });
    const practice = await prisma.practiceArea.create({
      data: {
        name: `Synthetic ${code} ${suffix}`,
        country: code,
        caseArea: "EMPLOYMENT",
      },
    });
    await prisma.caseArea.upsert({
      where: { country_code: { country: code, code: "EMPLOYMENT" } },
      create: {
        country: code,
        code: "EMPLOYMENT",
        name: "Employment",
        description: "Synthetic",
      },
      update: {},
    });
    for (const kind of [
      "client",
      "lawyer",
      ...(code === "KR" ? ["otherClient", "otherLawyer"] : []),
    ]) {
      const lawyer = kind.toLowerCase().includes("lawyer");
      const email = `${code.toLowerCase()}-${kind.toLowerCase()}-${suffix}@example.com`;
      const user = await prisma.user.create({
        data: {
          email,
          username: email,
          name: `Synthetic ${kind}`,
          password: hash,
          isEmailVerified: true,
          role: lawyer ? "LAWYER" : "USER",
          tenantId: tenant.id,
          approvalStatus: "ACTIVE",
          verifyBeforePlan: lawyer,
          setupCompletedAt: new Date(),
          soloChosenAt: lawyer ? new Date() : null,
          onboardingCompleted: true,
        },
      });
      let workspaceId;
      if (lawyer) {
        await prisma.lawyerClientProfile.create({
          data: {
            userId: user.id,
            country: code,
            verificationStatus: "VERIFIED",
            firstVerifiedAt: new Date(),
            verifiedAt: new Date(),
            acceptingRequests: true,
            practiceAreas: { create: { practiceAreaId: practice.id } },
            ...(code === "KR"
              ? {
                  krRegistration: {
                    create: {
                      registrationNumber: `SYN-KR-${user.id}`,
                      specialties: [],
                    },
                  },
                }
              : {}),
            ...(code === "UK"
              ? {
                  ukRegistration: {
                    create: {
                      regulator: "SRA",
                      qualifiedJurisdictions: ["England and Wales"],
                    },
                  },
                }
              : {}),
          },
        });
        workspaceId = (
          await prisma.organization.create({
            data: {
              name: `Synthetic ${code} ${kind}`,
              slug: `${code}-${kind}-${suffix}`,
              tenantId: tenant.id,
              createdById: user.id,
              members: {
                create: { userId: user.id, role: "OWNER", status: "ACCEPTED" },
              },
            },
          })
        ).id;
      } else workspaceId = (await svc.workspaceFor(user.id, user.name)).id;
      manifest.accounts[`${code}-${kind}`] = {
        email,
        password,
        id: user.id,
        workspaceId,
      };
    }
  }
  for (const lane of laneName
    ? [laneName]
    : ["web", "android", "api", "boundary", "rollback", "uk", "ph"]) {
    const code = lane === "uk" ? "UK" : lane === "ph" ? "PH" : "KR";
    const { id: userId, workspaceId: organizationId } =
      manifest.accounts[`${code}-client`];
    const source = await prisma.case.create({
      data: {
        userId,
        organizationId,
        caseName: `1111 ${lane}`,
        caseAreas: ["EMPLOYMENT"],
        clientCaseAreas: ["EMPLOYMENT"],
        ...(code === "UK" ? { ukJurisdiction: "England and Wales" } : {}),
      },
    });
    await prisma.caseClientIntake.create({
      data: { caseId: source.id, data: { summary: "summary-v1", people: [] } },
    });
    await prisma.intakeMessage.create({
      data: {
        caseId: source.id,
        userId,
        role: "user",
        content: "TRANSCRIPT_ONLY_1111",
      },
    });
    const files = [];
    for (const [name, marker] of [
      ["alpha.txt", "ALPHA-A1-1111"],
      ["decoy.txt", "PRIVATE-DECOY-1111"],
    ]) {
      const key = `synthetic/${source.id}/한 글/${name}`;
      const put = await s3.send(
        new aws.PutObjectCommand({
          Bucket,
          Key: key,
          Body: Buffer.from(marker),
          ContentType: "text/plain",
        }),
      );
      if (!put.VersionId || put.VersionId === "null")
        throw Error("Storage did not pin bytes");
      const file = await prisma.file.create({
        data: {
          filename: name,
          s3Key: key,
          fileUrl: `${process.env.AWS_S3_ENDPOINT}/${Bucket}/${key}`,
        },
      });
      const doc = await prisma.document.create({
        data: {
          userId,
          organizationId,
          caseId: source.id,
          fileId: file.id,
          name,
          mimeType: "text/plain",
          fileSize: Buffer.byteLength(marker),
          ragStatus: "READY",
        },
      });
      files.push({
        id: doc.id,
        name,
        versionId: put.VersionId,
        hash: createHash("sha256").update(marker).digest("hex"),
      });
    }
    manifest.lanes[lane] = { caseId: source.id, files };
  }
  writeFileSync(target, JSON.stringify(manifest, null, 2));
  return manifest;
}
async function main() {
  if (!existsSync(manifestFile) || process.argv.includes("--fresh"))
    await seed();
  if (process.argv.includes("--seed-only")) {
    await prisma.$disconnect();
    return;
  }
  const app = require("../../../src/app").default;
  // Stand in for client-web's same-origin file handler on the native fixture origin.
  const local = require("express")();
  local.get("/files/:token", async (req, res) => {
    try {
      const signed =
        await require("../../../src/services/files.service").default.resolve(
          req.params.token,
        );
      if (new URL(signed).origin !== process.env.AWS_S3_ENDPOINT)
        return res.sendStatus(502);
      const object = await fetch(signed);
      if (!object.ok) return res.sendStatus(404);
      res
        .type(object.headers.get("content-type") || "application/octet-stream")
        .send(Buffer.from(await object.arrayBuffer()));
    } catch {
      res.sendStatus(404);
    }
  });
  const handlers = app.listeners("request");
  app.removeAllListeners("request");
  app.on("request", (req, res) => {
    if (req.url.startsWith("/files/")) return local(req, res);
    for (const handle of handlers) handle.call(app, req, res);
  });
  app.listen(port, "127.0.0.1", () =>
    console.log(
      `Synthetic API at ${origin}. Private login manifest at ${manifestFile}.`,
    ),
  );
}
if (require.main === module)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
module.exports = { prisma, s3, aws, Bucket, manifestFile, seed, output };
