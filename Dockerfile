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
#
# The certificate is public (no private key) but is fetched at build time rather than
# committed, so it is not in this public repo. AIA is plain HTTP by design: integrity comes
# from the pinned digest below, not from the transport, and the build FAILS CLOSED if the
# download does not match. SC_INTERMEDIATE_SHA256 is the published SHA-256 fingerprint of
# the certificate, which is the digest of its DER encoding -- so sha256sum checks it directly.
#
# The URL is the CA Issuers address inside the court's own leaf certificate:
#   openssl s_client -connect sc.judiciary.gov.ph:443 -servername sc.judiciary.gov.ph \
#     </dev/null 2>/dev/null | openssl x509 -noout -text | grep -A2 "Authority Information"
#
# Intermediate valid to 2027-07-16. The court's leaf expires 2026-12-21 and may renew onto a
# different chain: then these two ARGs change, and the build breaking is the intended signal.
ARG SC_INTERMEDIATE_URL=http://secure.globalsign.com/cacert/gsgccr3evtlsca2025.crt
ARG SC_INTERMEDIATE_SHA256=1b2928021a4b89cf0f572a2436e914e25412ad58edee221e6c7c3c5437179a26
RUN mkdir -p /app/certs \
 && wget -q -O /tmp/int.der "$SC_INTERMEDIATE_URL" \
 && echo "$SC_INTERMEDIATE_SHA256  /tmp/int.der" | sha256sum -c - \
 && openssl x509 -inform der -in /tmp/int.der -out /app/certs/gsgccr3evtlsca2025.pem \
 && rm /tmp/int.der
ENV NODE_EXTRA_CA_CERTS=/app/certs/gsgccr3evtlsca2025.pem

EXPOSE 3001
ENV PORT=3001

CMD ["npm", "start"]
