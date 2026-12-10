FROM node:20-alpine AS builder
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci

COPY . .

RUN npx prisma generate
RUN npm run build

FROM node:22-alpine AS runner
# ffmpeg — Audio Overview's turn-by-turn Polly clips are merged with it (concat demuxer, no
# re-encoding) rather than naive Buffer concatenation, which glitches at each stitch point.
RUN apk add --no-cache openssl ffmpeg
WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json

# sc.judiciary.gov.ph (PH Supreme Court) sends its leaf certificate twice and omits the
# GlobalSign intermediate that signed it. Node will not chase a missing intermediate, so
# every jurisprudence PDF proxy and full-text fetch fails with UNABLE_TO_VERIFY_LEAF_SIGNATURE.
# Supplying the intermediate keeps verification ON -- never NODE_TLS_REJECT_UNAUTHORIZED=0.
# Intermediate valid to 2027-07-16. The court's leaf expires 2026-12-21 and may renew onto a
# different chain, so re-test the fetch then: a renewal can make this file wrong, not just stale.
COPY certs/gsgccr3evtlsca2025.pem /app/certs/
ENV NODE_EXTRA_CA_CERTS=/app/certs/gsgccr3evtlsca2025.pem

EXPOSE 3001
ENV PORT=3001

CMD ["npm", "start"]
