// src/app.ts
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import router from "./routes";
import CaseLawyerInviteCtrl from "./controllers/case-lawyer-invite.controller";
import LawyerInviteCtrl from "./controllers/lawyer-invite.controller";
import ForhuPaymentWebhookCtrl from "./controllers/forhu-payment-webhook.controller";
import graphifyInternalRouter from "./routes/graphify-internal.route";
import asyncHandler from "./utils/async-handler";
import KrAiTransferNoticeSvc from "./services/kr-ai-transfer-notice.service";
import errorHandler from "./middleware/error-handler.middleware";
import { isDev, CLIENT_URL } from "./config";
import setup from "./setup";
import swaggerSpec from "./swagger";
import cors from "cors";
import { apiCorsOptions } from "./lib/cors-options";
import cookieParser from "cookie-parser";
import { createServer } from "http";
import { initSocket } from "./lib/socket";
import { requestContextMiddleware } from "./lib/request-context";
import { snapshotWriteMiddleware } from "./utils/case-snapshot-cache";

const app = express();

app.set("trust proxy", 1);

app.use(cors(apiCorsOptions(CLIENT_URL)));

// Stripe's events for every site's account (and lawyers' Connect accounts), delivered by forhu-payment
// and signed with FORHU_PAYMENT_CALLBACK_SECRET over the exact bytes sent, so it takes the raw body and
// must stay ahead of express.json() below. It sits under /api because the hosts that share a domain
// with a frontend (uk-dev, uk.ilovelawyer.com) only route /api/* to this server; matched here first,
// it never reaches the /api router.
app.post("/api/webhooks/forhu-payment", express.raw({ type: "application/json", limit: "1mb" }), asyncHandler(ForhuPaymentWebhookCtrl.handle));

// ilovelawyer-graphify (the client document graph) reads documents and posts a signed callback here. Its callback
// is verified against the raw bytes, so it is mounted ahead of express.json() like the webhook above; every route
// needs the graphify service key (see routes/graphify-internal.route.ts).
app.use("/api/internal/graphify", graphifyInternalRouter);

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
// After the body parsers, which can drop AsyncLocalStorage context across their callbacks.
app.use(requestContextMiddleware);
// Any successful write drops the writer's cached Terminal snapshots (utils/case-snapshot-cache.ts).
app.use(snapshotWriteMiddleware);

// Set up rate limiting middleware
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
});

if (!isDev) app.use(limiter);

// Set up security headers
app.use(helmet());
app.disable("x-powered-by");

// The raw spec, for the frontends to generate types from and mock planned routes against.
app.get("/api-docs.json", (_req, res) => res.json(swaggerSpec));
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// The signup page's own-lawyer invite lookup (client-invites-own-lawyer): public, deliberately
// mounted here rather than through the /api router, so it never picks up validSession or any
// other authenticated-route middleware the router applies.
app.get("/api/case-lawyer-invites/:token", asyncHandler(CaseLawyerInviteCtrl.lookup));
app.get("/api/client/kr-ai-transfer-notice", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const notice = await KrAiTransferNoticeSvc.current();
  res.json(notice ? { en: notice.en, ko: notice.ko, version: notice.version } : null);
}));

// The invited-lawyer-preview's own build/reuse step: also public, also outside the /api router
// for the same reason as the lookup above. Keyed per token rather than per IP — the cost here is
// a guest account, an S3 document copy and (once T3 lands) an AI analysis run, not just a read,
// so the global 1000-per-15-minutes IP limit above is nowhere near tight enough on its own.
const previewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `case-lawyer-invite-preview:${req.params.token}`,
  message: { message: "Too many attempts. Try again in a few minutes." },
});
app.post("/api/case-lawyer-invites/:token/preview", previewLimiter, asyncHandler(CaseLawyerInviteCtrl.preview));

// The lawyer app's sign-up page reading an admin's lawyer invite (LawyerInviteSvc): public and outside
// the /api router like the lookup above. Per IP, tighter than the global limit: an unknown token and a
// replaced one answer the same 404, and this keeps guessing slow.
const lawyerInviteLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { message: "Too many attempts. Try again in a few minutes." },
});
app.get("/api/lawyer-invites/:token", lawyerInviteLookupLimiter, asyncHandler(LawyerInviteCtrl.lookup));

// Use router for routing
app.use("/api", router);
app.use("/api/v1", router);

// Must be mounted last: catches errors forwarded via asyncHandler/next(err)
app.use(errorHandler);

const server = createServer(app);

initSocket(server);

setup().catch((err) => {
  console.log(err);
});

export default server;
