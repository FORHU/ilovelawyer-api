import { OAS3Definition } from "swagger-jsdoc";
import { clientAppPaths } from "./swagger-client-app";
import { supportPaths, supportSchemas, supportTags } from "./swagger-support";
import { clientHandoffPaths, clientHandoffSchemas, clientHandoffTags } from "./swagger-client-handoff";

const swaggerSpec: OAS3Definition = {
  openapi: "3.0.0",
  info: {
    title: "ilovelawyer API",
    version: "1.0.0",
    description: "Backend API for the ilovelawyer Philippine legal AI platform",
  },
  servers: [{ url: "/api" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
      },
    },
    schemas: {
      AccessToken: {
        type: "object",
        description: "The refreshToken itself is never in the body — it's set as an httpOnly, SameSite=Lax cookie scoped to /api/auth.",
        properties: {
          accessToken: { type: "string" },
        },
      },
      UserAuthResponse: {
        type: "object",
        description: "The refreshToken itself is never in the body — it's set as an httpOnly, SameSite=Lax cookie scoped to /api/auth.",
        properties: {
          user: { $ref: "#/components/schemas/UserProfile" },
          accessToken: { type: "string" },
        },
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string" },
          username: { type: "string" },
          email: { type: "string" },
        },
      },
      UserProfile: {
        type: "object",
        properties: {
          id: { type: "string" },
          username: { type: "string" },
          email: { type: "string" },
          name: { type: "string", nullable: true },
          role: { type: "string", enum: ["USER", "LAWYER", "ADMIN"] },
          isEmailVerified: { type: "boolean" },
          onboardingCompleted: { type: "boolean", description: "Every product tour finished" },
          setupCompletedAt: { type: "string", format: "date-time", nullable: true, description: "Account setup after sign-up finished or skipped; null sends a lawyer to /onboarding" },
          soloChosenAt: {
            type: "string",
            format: "date-time",
            nullable: true,
            description: "When the lawyer chose to work solo (POST /users/me/solo). A solo lawyer has no organization: their work is in their own workspace, reached with no X-Organization-Id (docs/adr/0022)",
          },
          provider: { type: "string", nullable: true },
          avatarId: { type: "string", nullable: true },
          avatarUrl: {
            type: "string",
            nullable: true,
            description: "Same-origin /files/<token> image URL; null means no avatar (the app shows initials). Google signups start with their Google photo",
          },
          googleCalendarConnected: { type: "boolean", description: "True when a Google Calendar refresh token is stored (see /users/me/google-calendar)" },
          lastLoginAt: { type: "string", format: "date-time", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
          hasPassword: { type: "boolean", description: "False for Google-only accounts, which have no password to change" },
        },
      },
      File: {
        type: "object",
        properties: {
          id: { type: "string" },
          filename: { type: "string", nullable: true },
          fileUrl: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Consultation: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          caseId: { type: "string", nullable: true },
          title: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Message: {
        type: "object",
        properties: {
          id: { type: "string" },
          consultationId: { type: "string" },
          role: { type: "string", enum: ["user", "assistant", "system"] },
          content: { type: "string", description: "Empty when the message carries attachments but no typed text" },
          documents: {
            type: "array",
            items: { $ref: "#/components/schemas/UserDocument" },
            description: "Documents attached to this message, if any",
          },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      ConsultationInvite: {
        type: "object",
        properties: {
          id: { type: "string" },
          consultationId: { type: "string" },
          createdBy: { type: "string" },
          expiresAt: { type: "string", format: "date-time" },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      ConsultationParticipant: {
        type: "object",
        properties: {
          userId: { type: "string" },
          consultationId: { type: "string" },
          joinedAt: { type: "string", format: "date-time" },
          user: {
            type: "object",
            properties: {
              id: { type: "string" },
              username: { type: "string" },
              email: { type: "string" },
            },
          },
        },
      },
      LegalRagSummary: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string", nullable: true },
          case_no: { type: "string", nullable: true },
          year: { type: "integer", nullable: true },
          category: { type: "string", nullable: true },
          subcategory: { type: "string", nullable: true },
          concise_summary: { type: "string", nullable: true },
          source_url: { type: "string", nullable: true },
        },
      },
      LegalRagDetail: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string", nullable: true },
          case_no: { type: "string", nullable: true },
          year: { type: "integer", nullable: true },
          category: { type: "string", nullable: true },
          subcategory: { type: "string", nullable: true },
          source_url: { type: "string", nullable: true },
          summary: { type: "string", nullable: true },
          concise_summary: { type: "string", nullable: true },
          full_text: { type: "string", nullable: true },
          formatted_markdown: { type: "string", nullable: true },
          metadata_json: { type: "object", nullable: true },
          created_at: { type: "string", format: "date-time", nullable: true },
          updated_at: { type: "string", format: "date-time", nullable: true },
        },
      },
      LegalSourceDoc: {
        type: "object",
        properties: {
          item_id: { type: "string" },
          type: { type: "string" },
          title: { type: "string" },
          url: { type: "string", nullable: true },
          text_content: { type: "string" },
          formatted_markdown: { type: "string", nullable: true },
          gr_number: { type: "string" },
          law_number: { type: "string" },
          date: { type: "string" },
          year: { type: "string" },
        },
      },
      VectorSearchResult: {
        type: "object",
        properties: {
          document_id: { type: "string" },
          title: { type: "string" },
          category: { type: "string" },
          chunk_text: { type: "string" },
        },
      },
      Party: {
        type: "object",
        properties: {
          name: { type: "string" },
          designation: {
            type: "string",
            enum: ["Petitioner / Plaintiff", "Respondent / Defendant", "Intervenor / Third-Party"],
          },
          descriptor: {
            type: "string",
            nullable: true,
            maxLength: 200,
            description: "Lawyer-entered line shown under the party name, e.g. \"Rep. by Hollis & Marr\". Never AI-written.",
          },
        },
      },
      OutlookDriver: {
        type: "object",
        required: ["label", "direction"],
        properties: {
          label: { type: "string" },
          direction: { type: "string", enum: ["HELPS", "HURTS"] },
          sourceDocId: { type: "string", description: "Only present when it names a document on this case." },
        },
      },
      CaseOutlook: {
        type: "object",
        description: "AI case outlook as a band + confidence. Never a numeric score or probability.",
        properties: {
          id: { type: "string" },
          band: { type: "string", enum: ["FAVORABLE", "LEANS_FAVORABLE", "UNCERTAIN", "LEANS_UNFAVORABLE", "UNFAVORABLE"] },
          confidence: {
            type: "string",
            enum: ["LOW", "MEDIUM", "HIGH"],
            description: "Forced to LOW when the case has fewer than 3 READY documents or any OPEN FATAL / MISSING_EVIDENCE risk.",
          },
          rationale: { type: "string", description: "Written in the case's language." },
          drivers: { type: "array", items: { $ref: "#/components/schemas/OutlookDriver" } },
          createdAt: { type: "string", format: "date-time" },
          disclaimer: { type: "string", example: "AI assessment, not legal advice.", description: "Show under the outlook gauge." },
        },
      },
      OutlookHistoryItem: {
        type: "object",
        properties: {
          id: { type: "string" },
          band: { type: "string", enum: ["FAVORABLE", "LEANS_FAVORABLE", "UNCERTAIN", "LEANS_UNFAVORABLE", "UNFAVORABLE"] },
          confidence: { type: "string", enum: ["LOW", "MEDIUM", "HIGH"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      CaseRefreshOutcome: {
        type: "object",
        required: ["partial", "steps"],
        properties: {
          partial: { type: "boolean", description: "The refresh left usable output and one or more incomplete steps." },
          steps: {
            type: "object",
            additionalProperties: {
              type: "object",
              required: ["status"],
              properties: {
                status: { type: "string", enum: ["succeeded", "skipped", "failed"] },
                reason: { type: "string", description: "Safe machine-readable description of a skip or failure." },
                retryable: { type: "boolean", description: "Automatic retry budget remains for this outcome." },
                prerequisites: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
      CaseChangeSummary: {
        type: "object",
        properties: {
          id: { type: "string", description: "Also the refresh run's id" },
          caseId: { type: "string" },
          reason: {
            type: "string",
            enum: ["manual", "post-extraction", "regenerate"],
            description: "regenerate = one pane's own Regenerate; perPaneDeltas then holds that pane alone",
          },
          actorId: { type: "string", nullable: true },
          readyDocumentIds: { type: "array", items: { type: "string" } },
          documentsAdded: {
            type: "array",
            description: "Since the previous summary; empty on the first one",
            items: { type: "object", properties: { id: { type: "string" }, name: { type: "string", nullable: true } } },
          },
          documentsRemoved: {
            type: "array",
            items: { type: "object", properties: { id: { type: "string" }, name: { type: "string", nullable: true } } },
          },
          totalChanges: { type: "integer" },
          firstAnalysis: { type: "boolean", description: "The case's first analysis — nothing to compare with; the app shows no banner" },
          perPaneDeltas: {
            type: "object",
            description: "Keys: contradictions, findings, redTeam, reconstruction, outlook. Shapes in src/types/case-change.ts.",
          },
          refreshOutcome: { allOf: [{ $ref: "#/components/schemas/CaseRefreshOutcome" }], nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      WeeklyTrendPoint: {
        type: "object",
        properties: {
          weekStart: { type: "string", format: "date-time", description: "Monday 00:00 UTC" },
          added: { type: "integer", description: "Created during this week" },
          total: { type: "integer", description: "Created up to the end of this week" },
        },
      },
      CaseRisk: {
        type: "object",
        properties: {
          id: { type: "string" },
          caseId: { type: "string" },
          title: { type: "string" },
          description: { type: "string", nullable: true },
          severity: { type: "string", enum: ["FATAL", "MAJOR", "UNVERIFIED", "MISSING_EVIDENCE", "DEADLINE"] },
          status: { type: "string", enum: ["OPEN", "CONFIRMED", "ACCEPTED"] },
          confidence: {
            type: "string",
            enum: ["LOW", "MEDIUM", "HIGH"],
            nullable: true,
            description: "Optional, set by the lawyer. Null unless set; no AI writes risks.",
          },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      UserCase: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          caseName: { type: "string" },
          actionType: {
            type: "string",
            nullable: true,
            enum: ["Civil Litigation", "Criminal Proceeding", "Labor Dispute", "Commercial Arbitration"],
          },
          jurisdiction: { type: "string", nullable: true },
          notes: { type: "string", nullable: true },
          parties: { type: "array", items: { $ref: "#/components/schemas/Party" } },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Bookmark: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          itemId: { type: "string" },
          title: { type: "string" },
          type: { type: "string", enum: ["case", "source"] },
          reference: { type: "string", nullable: true },
          url: { type: "string", nullable: true },
          aiSummary: { type: "string", nullable: true },
          doctrine: { type: "string", nullable: true },
          facts: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      UserDocument: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          caseId: { type: "string", nullable: true },
          name: { type: "string", nullable: true },
          fileUrl: { type: "string", nullable: true },
          aiSummary: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Transcription: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          caseId: { type: "string", nullable: true },
          consultationId: { type: "string", nullable: true },
          title: { type: "string", nullable: true },
          audioFileId: { type: "string", nullable: true },
          transcript: { type: "string", nullable: true },
          duration: { type: "number", nullable: true },
          jobName: { type: "string", nullable: true },
          status: { type: "string", nullable: true },
          ragStatus: { type: "string", enum: ["PENDING", "READY", "FAILED"] },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Event: {
        type: "object",
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          googleEventId: { type: "string", nullable: true },
          title: { type: "string" },
          description: { type: "string", nullable: true },
          start: { type: "string", format: "date-time", nullable: true },
          end: { type: "string", format: "date-time", nullable: true },
          status: { type: "string", nullable: true },
          clientFeedback: { type: "string", nullable: true },
          htmlLink: { type: "string", nullable: true },
          iCalUID: { type: "string", nullable: true },
          attendees: { type: "array", items: { type: "object" }, nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Note: {
        type: "object",
        description: "A free-form note anchored to one calendar day — distinct from an Event/Appointment in that it has no start/end time.",
        properties: {
          id: { type: "string" },
          date: { type: "string", format: "date", description: "yyyy-MM-dd" },
          body: { type: "string" },
        },
      },
      Error: {
        type: "object",
        description: "Further fields may follow (HttpError.details), e.g. `status` on INVALID_REQUEST_STATUS.",
        properties: {
          message: { type: "string" },
          code: { type: "string", description: "Machine-readable reason, when the client may need to branch on why" },
        },
      },
      ...clientHandoffSchemas,
      ...supportSchemas,
    },
  },
  tags: [...clientHandoffTags, ...supportTags],
  paths: {
    ...clientHandoffPaths,
    ...supportPaths,
    // ── Health ────────────────────────────────────────────────────────────
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Health check — pings the database and Redis",
        responses: {
          200: {
            description: "All dependencies healthy",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    status: { type: "string", enum: ["ok"] },
                    database: { type: "string", enum: ["up", "down"] },
                    redis: { type: "string", enum: ["up", "down"] },
                  },
                },
              },
            },
          },
          503: {
            description: "One or more dependencies unreachable",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    status: { type: "string", enum: ["degraded"] },
                    database: { type: "string", enum: ["up", "down"] },
                    redis: { type: "string", enum: ["up", "down"] },
                  },
                },
              },
            },
          },
        },
      },
    },

    // ── Auth ──────────────────────────────────────────────────────────────
    "/auth/signup": {
      post: {
        tags: ["Auth"],
        summary: "Register a new user",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["username", "email", "password"],
                properties: {
                  username: { type: "string", example: "juandelacruz" },
                  email: { type: "string", format: "email", example: "juan@example.com" },
                  password: { type: "string", minLength: 10, example: "P@ssword123" },
                  acceptedTerms: { type: "boolean", enum: [true], description: "Terms of Service accepted; recorded as termsAcceptedAt/termsVersion" },
                  confirmedAdult: {
                    type: "boolean",
                    enum: [true],
                    description: "\"I am 18 or older\" ticked. Required for a KR client sign-up; recorded as ageConfirmedAt/ageConfirmationVersion for a client on any site. Ignored for a lawyer",
                  },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "User created", content: { "application/json": { schema: { $ref: "#/components/schemas/User" } } } },
          400: {
            description: "Validation error, or code AGE_CONFIRMATION_REQUIRED: a KR client sign-up without confirmedAdult. Nothing was created",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          409: {
            description:
              "Email or username already in use. From the client app (X-Client-App: user), an email registered to a lawyer account answers with code EMAIL_REGISTERED_AS_LAWYER.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Login with email and password",
        description: "Sets a refreshToken httpOnly cookie (session-only unless remember is true, in which case it persists for REFRESH_TOKEN_EXPIRY_DAYS).",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password"],
                properties: {
                  email: { type: "string", format: "email", example: "juan@example.com" },
                  password: { type: "string", example: "password123" },
                  remember: { type: "boolean", default: false, description: "Persist the refreshToken cookie across browser restarts" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Login successful", content: { "application/json": { schema: { $ref: "#/components/schemas/UserAuthResponse" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Invalid credentials", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          403: { description: "Email not verified", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          428: {
            description: "Credentials are correct, but this account predates the current password policy — call /auth/update-required-password instead of retrying login",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/auth/update-required-password": {
      post: {
        tags: ["Auth"],
        summary: "Complete the one-time forced password update for a legacy (pre-policy) account",
        description:
          "Called after login() responds 428. Re-verifies currentPassword (no session exists yet), sets newPassword, clears the account's mustChangePassword flag for good, and logs the user in — same response shape and refreshToken cookie behavior as /auth/login.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "currentPassword", "newPassword"],
                properties: {
                  email: { type: "string", format: "email", example: "juan@example.com" },
                  currentPassword: { type: "string" },
                  newPassword: { type: "string", minLength: 10, example: "P@ssword123" },
                  remember: { type: "boolean", default: false, description: "Persist the refreshToken cookie across browser restarts" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Password updated, login successful", content: { "application/json": { schema: { $ref: "#/components/schemas/UserAuthResponse" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Invalid email or current password", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: { description: "Account does not have a pending password update requirement", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/refresh": {
      post: {
        tags: ["Auth"],
        summary: "Rotate the refresh token and issue a new access token",
        description: "Reads the refreshToken from the httpOnly cookie (no request body) and sets a new rotated cookie in the response.",
        responses: {
          200: { description: "New access token issued", content: { "application/json": { schema: { $ref: "#/components/schemas/AccessToken" } } } },
          401: { description: "Invalid or expired refresh token", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/logout": {
      post: {
        tags: ["Auth"],
        summary: "Logout — revoke current session",
        description: "Reads the refreshToken from the httpOnly cookie (no request body), revokes it server-side, and clears the cookie.",
        responses: {
          200: { description: "Logged out successfully" },
        },
      },
    },
    "/auth/google": {
      post: {
        tags: ["Auth"],
        summary: "Login or register with Google OAuth",
        description: "Sets a refreshToken httpOnly cookie (session-only unless remember is true, in which case it persists for REFRESH_TOKEN_EXPIRY_DAYS).",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idToken"],
                properties: {
                  idToken: { type: "string", description: "Google OAuth access token (implicit flow)" },
                  remember: { type: "boolean", default: true, description: "Persist the refreshToken cookie across browser restarts" },
                  acceptedTerms: {
                    type: "boolean",
                    description: "Terms of Service accepted. Required only when this call would create the account; ignored for returning users",
                  },
                  confirmedAdult: {
                    type: "boolean",
                    description: "\"I am 18 or older\" ticked. Required only when this call would create a KR client account; recorded for a new client account on any site; ignored otherwise",
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Login successful", content: { "application/json": { schema: { $ref: "#/components/schemas/UserAuthResponse" } } } },
          401: { description: "Invalid Google token, or the Google email is not verified", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: {
            description:
              "Email already registered with a different sign-in method. code GOOGLE_LINK_REQUIRED (body also carries `email`) → call /auth/google/link with the account password; code GOOGLE_ACCOUNT_MISMATCH → the email is bound to a different Google account; no code → tenant mismatch or an account that can't be linked",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          428: {
            description:
              "code TERMS_ACCEPTANCE_REQUIRED — a new Google identity without acceptedTerms; code AGE_CONFIRMATION_REQUIRED — a new KR client without confirmedAdult. Nothing was created; retry with the same token and the missing flag set to true",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/auth/google/link": {
      post: {
        tags: ["Auth"],
        summary: "Connect a Google identity to the existing password account with the same email",
        description:
          "The follow-up to a GOOGLE_LINK_REQUIRED 409 from /auth/google. Requires the existing account's password; on success links the Google identity and logs the user in — same response shape and refreshToken cookie behavior as /auth/login.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idToken", "password"],
                properties: {
                  idToken: { type: "string", description: "Google OAuth access token (implicit flow)" },
                  password: { type: "string" },
                  remember: { type: "boolean", default: false, description: "Persist the refreshToken cookie across browser restarts" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Linked, login successful", content: { "application/json": { schema: { $ref: "#/components/schemas/UserAuthResponse" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Invalid Google token, or invalid email or password", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          403: { description: "Email not verified", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: {
            description: "Tenant mismatch, an account that can't be linked, or code GOOGLE_ACCOUNT_MISMATCH (already bound to another Google account)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          428: { description: "Password update required — same as /auth/login", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/google/refresh": {
      post: {
        tags: ["Auth"],
        summary: "Mint a fresh Google Calendar access token from the user's stored (encrypted) refresh token",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "New Google access token",
            content: { "application/json": { schema: { type: "object", properties: { access_token: { type: "string" } } } } },
          },
          409: {
            description: "GOOGLE_CALENDAR_NOT_CONNECTED, or GOOGLE_CALENDAR_RECONNECT_REQUIRED when Google revoked the grant (the stored tokens are cleared)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          502: { description: "Google unreachable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/forgot-password": {
      post: {
        tags: ["Auth"],
        summary: "Request a password reset email",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email"],
                properties: { email: { type: "string", format: "email" } },
              },
            },
          },
        },
        responses: {
          200: { description: "Reset email sent (silently skipped if email not found)" },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/native/sign-in-code": {
      post: {
        tags: ["Auth"],
        summary: "Client app: email me a sign-in code (B3)",
        description: "Same answer whatever the address. A six-digit code, good for 10 minutes, goes only to a verified client account on the market in X-Client-Tenant, at most once a minute; a Google account gets a note to use Continue with Google instead.",
        parameters: [{ name: "X-Client-Tenant", in: "header", required: true, schema: { type: "string", enum: ["UK", "KR", "PH"] } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email"], properties: { email: { type: "string", format: "email" } } } } } },
        responses: {
          200: { description: "Generic answer", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          429: { description: "Too many requests" },
        },
      },
    },
    "/auth/native/sign-in-code/verify": {
      post: {
        tags: ["Auth"],
        summary: "Client app: sign in with the emailed code (B3)",
        description: "Returns a native session bound to X-Client-Tenant, as /auth/native/login does. The code works once; five wrong tries spend it.",
        parameters: [{ name: "X-Client-Tenant", in: "header", required: true, schema: { type: "string", enum: ["UK", "KR", "PH"] } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email", "code"], properties: {
          email: { type: "string", format: "email" }, code: { type: "string", pattern: "^[0-9]{6}$" }, remember: { type: "boolean", default: false } } } } } },
        responses: {
          200: { description: "Signed in", content: { "application/json": { schema: { type: "object", properties: {
            user: { type: "object", properties: { id: { type: "string" }, role: { type: "string", enum: ["USER"] } } },
            tenantCode: { type: "string" }, remember: { type: "boolean" }, accessToken: { type: "string" }, refreshToken: { type: "string" } } } } } },
          400: { description: "SIGN_IN_CODE_INVALID (wrong, spent or expired), SIGN_IN_CODE_LOCKED (five wrong tries: ask for a new code), or a validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: { description: "WRONG_SITE: the account is on another market", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          429: { description: "Too many requests" },
        },
      },
    },
    "/auth/reset-password/validate": {
      get: {
        tags: ["Auth"],
        summary: "Check if a reset token is still valid (read-only)",
        parameters: [
          { name: "token", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "Validity check result",
            content: { "application/json": { schema: { type: "object", properties: { valid: { type: "boolean" } } } } },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/reset-password": {
      post: {
        tags: ["Auth"],
        summary: "Complete password reset — all prior sessions are revoked",
        description: "Sets a new refreshToken httpOnly cookie so the user stays signed in after reset.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["token", "password"],
                properties: {
                  token: { type: "string" },
                  password: { type: "string", minLength: 10 },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Password reset, new access token issued", content: { "application/json": { schema: { $ref: "#/components/schemas/AccessToken" } } } },
          400: { description: "Invalid or expired token", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/send-otp": {
      post: {
        tags: ["Auth"],
        summary: "Send (or resend) a 6-digit email verification code",
        description: "Intended to be called by the frontend right after a successful /auth/signup, and again for a \"resend code\" action.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email"],
                properties: { email: { type: "string", format: "email" } },
              },
            },
          },
        },
        responses: {
          200: { description: "Verification code sent", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "User not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/cancel-signup": {
      post: {
        tags: ["Auth"],
        summary: "Cancel a pending, unverified signup so the email can be reused",
        description: "Called by the frontend's \"Use a different email\" action on the sign-up OTP screen. Scoped so it only ever deletes a row that is still isEmailVerified:false and approvalStatus:PENDING — a verified or admin-approved/denied account is left untouched. Same anti-enumeration response shape regardless of whether anything matched.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email"],
                properties: { email: { type: "string", format: "email" } },
              },
            },
          },
        },
        responses: {
          200: { description: "Pending signup cancelled if one existed", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/auth/verify-otp": {
      post: {
        tags: ["Auth"],
        summary: "Verify the emailed code and log the user in",
        description: "On success, marks the account as isEmailVerified and sets a refreshToken httpOnly cookie, same as login.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "code"],
                properties: {
                  email: { type: "string", format: "email" },
                  code: { type: "string", minLength: 6, maxLength: 6, example: "123456" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Email verified, login successful", content: { "application/json": { schema: { $ref: "#/components/schemas/UserAuthResponse" } } } },
          400: { description: "Invalid or expired code", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Users ─────────────────────────────────────────────────────────────
    "/users/me": {
      get: {
        tags: ["Users"],
        summary: "Get the current authenticated user's profile",
        description:
          "Also carries `planGate` (OPEN, AWAITING_VERIFICATION or CHOOSE_PLAN — see GET /users/me/plan-gate), so the lawyer app can route a lawyer held by verify before plan without a second request. Only this response, POST /users/me/setup/complete and POST /users/me/solo carry it.",
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: "Current user profile", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "User not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      patch: {
        tags: ["Users"],
        summary: "Update the current authenticated user's name and/or username",
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  username: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Updated user profile", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: { description: "Username already taken", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Users"],
        summary: "Delete the current user's account",
        security: [{ bearerAuth: [] }],
        responses: {
          204: { description: "Account deleted" },
          409: {
            description:
              "OPEN_LAWYER_REQUESTS (client accounts): a lawyer request is REQUESTED, ROUTED, CLAIMED, QUOTED, CONFIRMED or ENGAGED. `requests` lists them, each with the `action` to take first (see GET /client/support/actions/deletion-check). Also 409 when deletion is already scheduled.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/users/me/solo": {
      post: {
        tags: ["Users"],
        summary: "Work solo: no organization is created",
        description:
          "Sets soloChosenAt (once; a second call keeps the first date) and returns the user. A solo lawyer's cases, consultations, documents, notes and calendar live in their own workspace, which has no organization: the app sends no X-Organization-Id for it, and its site is the account's own. They can create or join a firm later; what they made solo stays theirs. Lawyers only. See docs/adr/0022.",
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: "The user", content: { "application/json": { schema: { $ref: "#/components/schemas/User" } } } },
          403: { description: "NOT_A_LAWYER", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          409: { description: "NO_SITE: the account has no site (UK or PH)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/users/me/plan-gate": {
      get: {
        tags: ["Users"],
        summary: "Verify before plan: where the lawyer app sends this lawyer",
        description:
          "UK only, for lawyers who signed up since verify before plan, working solo or as a firm's founder. AWAITING_VERIFICATION: their Lawyer Application hasn't been verified yet, so the app shows the waiting page and every endpoint but sign-in, the account itself (/users/me), consents, organizations, payment plans, billing, practice areas, jurisdictions and notifications answers 403 VERIFICATION_REQUIRED. CHOOSE_PLAN: verified, so the app shows the plan step, and those endpoints answer 403 PLAN_NOT_CHOSEN until they subscribe or go on without paying. OPEN for everyone else, as before.",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "The gate",
            content: { "application/json": { schema: { type: "object", properties: { state: { type: "string", enum: ["OPEN", "AWAITING_VERIFICATION", "CHOOSE_PLAN"] } } } } },
          },
        },
      },
    },
    "/users/me/plan-gate/start": {
      post: {
        tags: ["Users"],
        summary: "Verify before plan: go on without paying",
        description:
          "The plan step's alternative to subscribing. A verified solo lawyer's site-configured free trial starts now; a verified founder's firm stays on the unpaid plan, with no trial. Does nothing once a plan is chosen. Returns the gate, OPEN after it.",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "The gate",
            content: { "application/json": { schema: { type: "object", properties: { state: { type: "string", enum: ["OPEN", "AWAITING_VERIFICATION", "CHOOSE_PLAN"] } } } } },
          },
          409: {
            description:
              "VERIFICATION_REQUIRED: the application isn't verified yet. WORKSPACE_REQUIRED: they haven't chosen solo or a firm yet. PLAN_NOT_STARTED: the account isn't approved, so the trial can't start.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/users/me/avatar": {
      put: {
        tags: ["Users"],
        summary: "Upload or replace the current user's avatar",
        description: "JPEG, PNG or WebP (checked by content, not extension), up to 2 MB. The previous avatar File is soft-deleted.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: { type: "object", required: ["avatar"], properties: { avatar: { type: "string", format: "binary" } } },
            },
          },
        },
        responses: {
          200: { description: "Updated profile", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          400: { description: "Missing file or not a JPEG/PNG/WebP image", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          413: { description: "Larger than 2 MB", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Users"],
        summary: "Remove the current user's avatar (back to initials)",
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: "Updated profile", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/users/me/google-calendar": {
      post: {
        tags: ["Users"],
        summary: "Connect Google Calendar",
        description:
          "Exchanges the one-time code from the app's Google auth-code popup (scope calendar.events) and stores the refresh token encrypted. Separate from sign-in; any Google account may be connected; never changes provider. Once connected, appointments sync both ways with the user's primary Google Calendar: app changes are pushed on create, edit, cancel (kept, marked 'Cancelled:') and delete (GoogleCalendarSyncSvc); title, time and note edits made in Google on app-created events are pulled about every 2 minutes, and deleting one in Google cancels the appointment (GoogleCalendarPullSvc).",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string" } } } } },
        },
        responses: {
          200: { description: "Updated profile (googleCalendarConnected: true)", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          400: {
            description: "Code rejected by Google, calendar access not granted (GOOGLE_CALENDAR_SCOPE_MISSING), or no offline access",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          503: { description: "GOOGLE_TOKEN_ENC_KEY not configured on this server", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Users"],
        summary: "Disconnect Google Calendar",
        description: "Stops the watch channel, revokes the grant at Google and clears the stored tokens. Google-side failures don't block the local disconnect.",
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: "Updated profile (googleCalendarConnected: false)", content: { "application/json": { schema: { $ref: "#/components/schemas/UserProfile" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/users/me/change-password": {
      post: {
        tags: ["Users"],
        summary: "Change the current authenticated user's password",
        description: "Requires the current password. Not available for Google-only accounts (hasPassword: false on UserProfile).",
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["currentPassword", "newPassword"],
                properties: {
                  currentPassword: { type: "string" },
                  newPassword: { type: "string", minLength: 10 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Password updated",
            content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } },
          },
          400: {
            description: "Validation error, incorrect current password, or account has no password to change",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Chat ──────────────────────────────────────────────────────────────
    "/chat/session": {
      get: {
        tags: ["Chat"],
        summary: "Get a ChatWonder session ID for streaming",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "Session ID",
            content: { "application/json": { schema: { type: "object", properties: { session_id: { type: "string" } } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations": {
      get: {
        tags: ["Chat"],
        summary: "List all consultations for the current user",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "query", schema: { type: "string" }, description: "Filter consultations linked to a single Case" },
        ],
        responses: {
          200: {
            description: "List of consultations",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Consultation" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Chat"],
        summary: "Create a new consultation",
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string", description: "Optional — omit to enable auto-title generation" },
                  caseId: { type: "string", description: "Link to one of the user's Cases (set only at creation, not reassignable later)" },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "Consultation created", content: { "application/json": { schema: { $ref: "#/components/schemas/Consultation" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "caseId not found or not owned by the user", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations/{consultationId}": {
      patch: {
        tags: ["Chat"],
        summary: "Rename a consultation",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["title"],
                properties: { title: { type: "string" } },
              },
            },
          },
        },
        responses: {
          200: { description: "Consultation renamed", content: { "application/json": { schema: { $ref: "#/components/schemas/Consultation" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Consultation not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Chat"],
        summary: "Delete a consultation and all its messages",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Consultation deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Consultation not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations/{consultationId}/messages": {
      get: {
        tags: ["Chat"],
        summary: "List all messages in a consultation",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Messages",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Message" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Chat"],
        summary: "Send a message — streams the AI response via chunked transfer encoding",
        description:
          "Grounds on READY documents attached to this consultation first (consultation-specific data source). If none, falls back to READY case documents when the consultation (or request body) has a caseId. Case metadata is still injected when a case is linked.",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["message", "sessionId"],
                properties: {
                  message: {
                    type: "string",
                    example: "What is the penalty under R.A. 9262?",
                    description: "May be an empty string only if documentIds carries at least one attachment",
                  },
                  sessionId: { type: "string", description: "ChatWonder session ID from GET /chat/session" },
                  documentContext: { type: "string", description: "Optional extra context to pass to the AI, combined with Case context and legal-RAG retrieval" },
                  caseDocumentId: { type: "string", description: "Optional single document to ground on (skips case-wide ranking)" },
                  caseId: {
                    type: "string",
                    format: "uuid",
                    description:
                      "Optional Case id when the consultation is not already linked — used by case-portfolio chat to ground on that case's READY documents",
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Streamed plain-text AI response", content: { "text/plain": { schema: { type: "string" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations/{consultationId}/relevant-chunks": {
      post: {
        tags: ["Chat"],
        summary:
          "Rank READY consultation-document chunks by similarity to a query — returns caseDocumentIds + caseDocumentChunkIds for chat-wonder grounding",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["query"],
                properties: {
                  query: { type: "string", minLength: 1 },
                  limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Ranked document and chunk ids for chat-wonder",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    caseDocumentIds: { type: "array", items: { type: "string", format: "uuid" } },
                    caseDocumentChunkIds: { type: "array", items: { type: "string", format: "uuid" } },
                  },
                },
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Consultation not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations/{consultationId}/messages/{messageId}": {
      delete: {
        tags: ["Chat"],
        summary: "Delete a single message",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "consultationId", in: "path", required: true, schema: { type: "string" } },
          { name: "messageId", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          204: { description: "Message deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Message not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Chat Invites ──────────────────────────────────────────────────────
    "/chat/consultations/{consultationId}/invites": {
      get: {
        tags: ["Chat Invites"],
        summary: "List all invites for a consultation",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "List of invites",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ConsultationInvite" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Chat Invites"],
        summary: "Create a new invite link for a consultation (48-hour TTL)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          201: { description: "Invite created", content: { "application/json": { schema: { $ref: "#/components/schemas/ConsultationInvite" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          403: { description: "Not the consultation owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/invites/{id}": {
      get: {
        tags: ["Chat Invites"],
        summary: "Get invite details by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Invite detail", content: { "application/json": { schema: { $ref: "#/components/schemas/ConsultationInvite" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Invite not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Chat Invites"],
        summary: "Delete an invite (only the creator can delete)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Invite deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          403: { description: "Not the invite creator", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/invites/{id}/accept": {
      post: {
        tags: ["Chat Invites"],
        summary: "Accept an invite — joins the current user as a consultation participant",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Joined consultation", content: { "application/json": { schema: { $ref: "#/components/schemas/ConsultationParticipant" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Invite not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          410: { description: "Invite expired", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Chat Participants ─────────────────────────────────────────────────
    "/chat/consultations/{consultationId}/participants": {
      get: {
        tags: ["Chat Participants"],
        summary: "List participants in a consultation",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "consultationId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "List of participants",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ConsultationParticipant" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/chat/consultations/{consultationId}/participants/{userId}": {
      delete: {
        tags: ["Chat Participants"],
        summary: "Remove a participant from a consultation (owner only)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "consultationId", in: "path", required: true, schema: { type: "string" } },
          { name: "userId", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          204: { description: "Participant removed" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          403: { description: "Not the consultation owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Participant not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Legal RAG ─────────────────────────────────────────────────────────
    "/legal-rag/categories": {
      get: {
        tags: ["Legal RAG"],
        summary: "List distinct categories, or subcategories for a given category",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "category", in: "query", schema: { type: "string" }, description: "If set, returns subcategories for this category instead of the category list" },
        ],
        responses: {
          200: {
            description: "Categories or subcategories",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    categories: { type: "array", items: { type: "string" } },
                    subcategories: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag/search-vector": {
      post: {
        tags: ["Legal RAG"],
        summary: "Raw vector similarity search — accepts a pre-computed embedding directly (distinct from GET /legal/search, which embeds a text query server-side)",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["embedding"],
                properties: {
                  embedding: { type: "array", items: { type: "number" }, description: "Float embedding vector, e.g. length 1536" },
                  limit: { type: "integer", default: 10, minimum: 1, maximum: 100 },
                  offset: { type: "integer", default: 0, minimum: 0 },
                  minSimilarity: { type: "number", default: 0.3, minimum: 0, maximum: 1 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Matching chunks with parent document info",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    results: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          document_id: { type: "string" },
                          chunk_index: { type: "integer" },
                          chunk_text: { type: "string" },
                          char_count: { type: "integer" },
                          created_at: { type: "string", format: "date-time" },
                          similarity: { type: "number" },
                          document: {
                            type: "object",
                            properties: {
                              id: { type: "string" },
                              title: { type: "string", nullable: true },
                              category: { type: "string" },
                              subcategory: { type: "string", nullable: true },
                              case_no: { type: "string", nullable: true },
                              year: { type: "integer", nullable: true },
                              source_url: { type: "string", nullable: true },
                              concise_summary: { type: "string", nullable: true },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag/format-documents": {
      post: {
        tags: ["Legal RAG"],
        summary: "Batch-format legal documents into formatted_markdown (proxies Chat Wonder) — can take up to an hour when all=true",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "force", in: "query", schema: { type: "boolean", default: false }, description: "Re-format documents that already have formatted_markdown" },
          { name: "all", in: "query", schema: { type: "boolean", default: false }, description: "Format all eligible documents rather than a limited batch" },
          { name: "generate_title", in: "query", schema: { type: "boolean", default: true } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
          { name: "delay", in: "query", schema: { type: "number", minimum: 0 }, description: "Delay in seconds between documents" },
        ],
        responses: {
          200: { description: "Batch format result (shape defined by Chat Wonder)", content: { "application/json": { schema: { type: "object" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          502: { description: "Chat Wonder format failed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag/{id}/format": {
      post: {
        tags: ["Legal RAG"],
        summary: "Format a single legal document into formatted_markdown (proxies Chat Wonder)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "integer" } },
          { name: "force", in: "query", schema: { type: "boolean", default: false }, description: "Re-format even if formatted_markdown already exists" },
          { name: "generate_title", in: "query", schema: { type: "boolean", default: true } },
        ],
        responses: {
          200: { description: "Format result (shape defined by Chat Wonder)", content: { "application/json": { schema: { type: "object" } } } },
          400: { description: "Invalid ID", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          502: { description: "Chat Wonder format failed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag": {
      get: {
        tags: ["Legal RAG"],
        summary: "List case-law documents (paginated, filterable)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "page", in: "query", schema: { type: "integer", default: 1 } },
          { name: "limit", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
          { name: "category", in: "query", schema: { type: "string" } },
          { name: "year", in: "query", schema: { type: "integer" } },
          { name: "search", in: "query", schema: { type: "string" }, description: "Search by title or case number" },
        ],
        responses: {
          200: {
            description: "Paginated list",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    total: { type: "integer" },
                    data: { type: "array", items: { $ref: "#/components/schemas/LegalRagSummary" } },
                  },
                },
              },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag/{id}/related": {
      get: {
        tags: ["Legal RAG"],
        summary: "Find documents related to a given document via chunk-embedding similarity",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "integer" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 5, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: {
            description: "Related documents",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    related: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          title: { type: "string", nullable: true },
                          case_no: { type: "string", nullable: true },
                          category: { type: "string" },
                          subcategory: { type: "string", nullable: true },
                          year: { type: "integer", nullable: true },
                          concise_summary: { type: "string", nullable: true },
                          similarity: { type: "number" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { description: "Invalid ID", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal-rag/{id}": {
      get: {
        tags: ["Legal RAG"],
        summary: "Get full case-law document by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: {
          200: { description: "Document detail", content: { "application/json": { schema: { $ref: "#/components/schemas/LegalRagDetail" } } } },
          400: { description: "Invalid ID", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Legal ─────────────────────────────────────────────────────────────
    "/legal/case/{itemId}": {
      get: {
        tags: ["Legal"],
        summary: "Get a source-page document by item ID (used by frontend /sources page)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "itemId", in: "path", required: true, schema: { type: "string" }, description: "Numeric legal document ID" },
          { name: "title", in: "query", schema: { type: "string" }, description: "Optional title hint for fallback lookup" },
        ],
        responses: {
          200: { description: "Source document", content: { "application/json": { schema: { $ref: "#/components/schemas/LegalSourceDoc" } } } },
          400: { description: "Invalid item_id", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/legal/search": {
      get: {
        tags: ["Legal"],
        summary: "Semantic vector search over legal documents",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string", minLength: 2 }, description: "Natural-language search query" },
          { name: "limit", in: "query", schema: { type: "integer", default: 5, minimum: 1, maximum: 20 } },
        ],
        responses: {
          200: {
            description: "Vector search results",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/VectorSearchResult" } } } },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Legal Source Analysis ─────────────────────────────────────────────
    "/legal-source-analysis": {
      post: {
        tags: ["Legal Source Analysis"],
        summary: "Analyze a legal keyword — returns AI-generated insights with cached results",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["keyword"],
                properties: { keyword: { type: "string", example: "R.A. 9262" } },
              },
            },
          },
        },
        responses: {
          200: { description: "Analysis result", content: { "application/json": { schema: { type: "object" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Files ─────────────────────────────────────────────────────────────
    "/files/upload": {
      post: {
        tags: ["Files"],
        summary: "Upload a file to S3 and get back its URL",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["file"],
                properties: { file: { type: "string", format: "binary" } },
              },
            },
          },
        },
        responses: {
          201: { description: "File uploaded", content: { "application/json": { schema: { $ref: "#/components/schemas/File" } } } },
          400: { description: "No file provided", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── My Cases ──────────────────────────────────────────────────────────
    "/my-cases": {
      post: {
        tags: ["My Cases"],
        summary: "Create a new case",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["caseName"],
                properties: {
                  caseName: { type: "string", example: "Smith vs. Jones — Custody Dispute" },
                  actionType: {
                    type: "string",
                    enum: ["Civil Litigation", "Criminal Proceeding", "Labor Dispute", "Commercial Arbitration"],
                  },
                  jurisdiction: { type: "string" },
                  notes: { type: "string" },
                  parties: { type: "array", items: { $ref: "#/components/schemas/Party" } },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "Case created", content: { "application/json": { schema: { $ref: "#/components/schemas/UserCase" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      get: {
        tags: ["My Cases"],
        summary: "List the current user's cases (paginated)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "page", in: "query", schema: { type: "integer", default: 1 } },
          { name: "limit", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
        ],
        responses: {
          200: {
            description: "Paginated cases",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    total: { type: "integer" },
                    data: { type: "array", items: { $ref: "#/components/schemas/UserCase" } },
                  },
                },
              },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/my-cases/{id}": {
      get: {
        tags: ["My Cases"],
        summary: "Get a case by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Case detail", content: { "application/json": { schema: { $ref: "#/components/schemas/UserCase" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      patch: {
        tags: ["My Cases"],
        summary: "Update a case",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  caseName: { type: "string" },
                  actionType: {
                    type: "string",
                    enum: ["Civil Litigation", "Criminal Proceeding", "Labor Dispute", "Commercial Arbitration"],
                  },
                  jurisdiction: { type: "string" },
                  notes: { type: "string" },
                  parties: { type: "array", items: { $ref: "#/components/schemas/Party" } },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Case updated", content: { "application/json": { schema: { $ref: "#/components/schemas/UserCase" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["My Cases"],
        summary: "Delete a case",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Case deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    "/my-cases/{caseId}/relevant-chunks": {
      post: {
        tags: ["My Cases"],
        summary:
          "Rank READY case-document chunks by similarity to a query — returns caseDocumentIds + caseDocumentChunkIds for chat-wonder grounding",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["query"],
                properties: {
                  query: { type: "string", minLength: 1, description: "Natural-language question to rank chunks against" },
                  limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Ranked document and chunk ids for chat-wonder",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    caseDocumentIds: { type: "array", items: { type: "string", format: "uuid" } },
                    caseDocumentChunkIds: { type: "array", items: { type: "string", format: "uuid" } },
                  },
                },
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Case not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Bookmarks ─────────────────────────────────────────────────────────
    "/bookmarks": {
      get: {
        tags: ["Bookmarks"],
        summary: "List all bookmarks for the current user",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "Bookmarks",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Bookmark" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Bookmarks"],
        summary: "Create a bookmark",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["itemId", "title", "type"],
                properties: {
                  itemId: { type: "string" },
                  title: { type: "string" },
                  type: { type: "string", enum: ["case", "source"] },
                  reference: { type: "string" },
                  url: { type: "string", format: "uri" },
                  aiSummary: { type: "string" },
                  doctrine: { type: "string" },
                  facts: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "Bookmark created", content: { "application/json": { schema: { $ref: "#/components/schemas/Bookmark" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/bookmarks/check": {
      get: {
        tags: ["Bookmarks"],
        summary: "Check whether a given itemId is already bookmarked by the current user",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "itemId", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "Check result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    bookmarked: { type: "boolean" },
                    bookmark: { $ref: "#/components/schemas/Bookmark", nullable: true } as object,
                  },
                },
              },
            },
          },
          400: { description: "itemId missing", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/bookmarks/{id}": {
      get: {
        tags: ["Bookmarks"],
        summary: "Get a bookmark by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Bookmark detail", content: { "application/json": { schema: { $ref: "#/components/schemas/Bookmark" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Bookmarks"],
        summary: "Delete a bookmark",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Bookmark deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Documents ─────────────────────────────────────────────────────────
    "/documents": {
      get: {
        tags: ["Documents"],
        summary: "List user documents — optionally filtered by caseId",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "query", schema: { type: "string" }, description: "Filter by case ID" },
          { name: "consultationId", in: "query", schema: { type: "string" }, description: "Filter by consultation ID" },
        ],
        responses: {
          200: {
            description: "Documents",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/UserDocument" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Documents"],
        summary:
          "Record a Document row for a file already uploaded to S3 via a presigned PUT (see POST /documents/presign). Accepts either a single-document body or a batch body ({ items: [...] }, max 50); the batch form records several Document rows in one transaction and returns an array.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  {
                    type: "object",
                    required: ["key", "name"],
                    properties: {
                      key: { type: "string", description: "The S3 key returned by POST /documents/presign" },
                      name: { type: "string", description: "Display name (typically the original filename)" },
                      contentType: { type: "string" },
                      fileSize: { type: "integer", minimum: 0, maximum: 1073741824, description: "File size in bytes" },
                      caseId: { type: "string", description: "Associate with a case (optional)" },
                    },
                  },
                  {
                    type: "object",
                    required: ["items"],
                    properties: {
                      items: {
                        type: "array",
                        minItems: 1,
                        maxItems: 50,
                        items: {
                          type: "object",
                          required: ["key", "name"],
                          properties: {
                            key: { type: "string", description: "The S3 key returned by POST /documents/presign" },
                            name: { type: "string", description: "Display name (typically the original filename)" },
                            contentType: { type: "string" },
                            fileSize: { type: "integer", minimum: 0, maximum: 1073741824, description: "File size in bytes" },
                          },
                        },
                      },
                      caseId: { type: "string", description: "Associate all documents with a case (optional)" },
                      consultationId: { type: "string", description: "Associate all documents with a consultation (optional)" },
                    },
                  },
                ],
              } as object,
            },
          },
        },
        responses: {
          201: {
            description: "Document(s) recorded — a single UserDocument for the single-document shape, or an array for the batch shape",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { $ref: "#/components/schemas/UserDocument" },
                    { type: "array", items: { $ref: "#/components/schemas/UserDocument" } },
                  ],
                } as object,
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/documents/presign": {
      post: {
        tags: ["Documents"],
        summary: "Get a presigned S3 PUT URL to upload a document's bytes directly, bypassing the API. Accepts a single file or a batch ({ files: [...] }, max 50).",
        description:
          "No size limit. When fileSize is sent it is signed into the URL, so S3 rejects (403) a PUT of any other size. URLs expire after 1 hour.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  {
                    type: "object",
                    required: ["filename", "contentType"],
                    properties: {
                      filename: { type: "string" },
                      contentType: { type: "string" },
                      fileSize: {
                        type: "integer",
                        minimum: 0,
                        maximum: 1073741824,
                        description: "File size in bytes. Optional for now (will become required); when sent, the URL only accepts a PUT of exactly this size.",
                      },
                      caseId: {
                        type: "string",
                        description:
                          "Associate with a case (optional). When given, the returned key is scoped under documents/cases/{caseId}/, taking precedence over consultationId.",
                      },
                      consultationId: {
                        type: "string",
                        description:
                          "Associate with a consultation (optional). Ignored when caseId is given. When given (and caseId is not), the returned key is scoped under documents/consultations/{consultationId}/; when neither is given, under documents/users/{userId}/.",
                      },
                    },
                  },
                  {
                    type: "object",
                    required: ["files"],
                    properties: {
                      files: {
                        type: "array",
                        minItems: 1,
                        maxItems: 50,
                        items: {
                          type: "object",
                          required: ["filename", "contentType"],
                          properties: {
                            filename: { type: "string" },
                            contentType: { type: "string" },
                            fileSize: { type: "integer", minimum: 0, maximum: 1073741824, description: "File size in bytes (see the single-file form)" },
                          },
                        },
                      },
                      caseId: { type: "string" },
                      consultationId: { type: "string" },
                    },
                  },
                ],
              } as object,
            },
          },
        },
        responses: {
          200: {
            description: "Presigned upload URL(s) and S3 key(s) to pass to POST /documents afterward",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { type: "object", properties: { uploadUrl: { type: "string" }, key: { type: "string" } } },
                    {
                      type: "object",
                      properties: {
                        items: {
                          type: "array",
                          items: { type: "object", properties: { uploadUrl: { type: "string" }, key: { type: "string" } } },
                        },
                      },
                    },
                  ],
                } as object,
              },
            },
          },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/documents/{id}": {
      get: {
        tags: ["Documents"],
        summary: "Get a document by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Document detail", content: { "application/json": { schema: { $ref: "#/components/schemas/UserDocument" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      patch: {
        tags: ["Documents"],
        summary: "Update a document's metadata",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  caseId: { type: "string", nullable: true },
                  aiSummary: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          204: { description: "Document updated" },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Documents"],
        summary: "Delete a document",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Document deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    "/documents/{id}/text-preview": {
      get: {
        tags: ["Documents"],
        summary: "Extract a document's plain text for in-app preview of formats with no rich viewer (e.g. legacy .doc)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Extracted text",
            content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } } } } },
          },
          400: { description: "Text preview not available for this file type", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Transcriptions ────────────────────────────────────────────────────
    "/transcriptions": {
      get: {
        tags: ["Transcriptions"],
        summary: "List all transcriptions for the current user",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "Transcriptions",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Transcription" } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Transcriptions"],
        summary: "Create a transcription record",
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  audioFileId: { type: "string", format: "uuid" },
                  transcript: { type: "string" },
                  duration: { type: "number" },
                  caseId: { type: "string", nullable: true },
                  consultationId: { type: "string", nullable: true },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "Transcription created", content: { "application/json": { schema: { $ref: "#/components/schemas/Transcription" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/transcriptions/{id}": {
      get: {
        tags: ["Transcriptions"],
        summary: "Get a transcription by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Transcription detail", content: { "application/json": { schema: { $ref: "#/components/schemas/Transcription" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      patch: {
        tags: ["Transcriptions"],
        summary: "Update a transcription",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  transcript: { type: "string" },
                  duration: { type: "number" },
                  caseId: { type: "string", nullable: true },
                  consultationId: { type: "string", nullable: true },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Transcription updated", content: { "application/json": { schema: { $ref: "#/components/schemas/Transcription" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Transcriptions"],
        summary: "Delete a transcription",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Transcription deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/transcriptions/{id}/start-job": {
      post: {
        tags: ["Transcriptions"],
        summary: "Start an AWS Transcribe batch job for this transcription",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Job started", content: { "application/json": { schema: { type: "object", properties: { jobName: { type: "string" }, status: { type: "string" } } } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/transcriptions/{id}/poll-job": {
      get: {
        tags: ["Transcriptions"],
        summary: "Poll the status of an AWS Transcribe batch job",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Job status",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["IN_PROGRESS", "COMPLETED", "FAILED"] },
                    transcript: { type: "string", nullable: true },
                  },
                },
              },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/transcriptions/{id}/chunk": {
      post: {
        tags: ["Transcriptions"],
        summary: "Chunk and embed this transcription's text for Case Chat retrieval (ADR 0013)",
        description: "Reuses the same chunking (~2000 chars, ~300 char overlap) and embedding (text-embedding-3-small) pipeline as Case Document RAG, but scoped to Transcription.transcript instead of an uploaded file. Idempotent — re-calling deletes and re-inserts fresh chunks. Call this once the AWS Transcribe job reaches COMPLETED; chunking does not require caseId/consultationId to be set on the transcription first.",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Chunking result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ragStatus: { type: "string", enum: ["READY", "FAILED"] },
                    chunkCount: { type: "number" },
                  },
                },
              },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Events ────────────────────────────────────────────────────────────
    "/events": {
      get: {
        tags: ["Events"],
        summary: "List events for the current user",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "startRange", in: "query", schema: { type: "string", format: "date-time" } },
          { name: "endRange", in: "query", schema: { type: "string", format: "date-time" } },
          { name: "excludeId", in: "query", schema: { type: "string" } },
          { name: "excludeStatus", in: "query", schema: { type: "string" } },
          { name: "limitOne", in: "query", schema: { type: "boolean" } },
        ],
        responses: {
          200: {
            description: "Events",
            content: {
              "application/json": {
                schema: { type: "object", properties: { events: { type: "array", items: { $ref: "#/components/schemas/Event" } } } },
              },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Events"],
        summary: "Create an event",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Event" } } },
        },
        responses: {
          201: { description: "Event created", content: { "application/json": { schema: { type: "object", properties: { event: { $ref: "#/components/schemas/Event" } } } } },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/events/{id}": {
      get: {
        tags: ["Events"],
        summary: "Get an event by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Event", content: { "application/json": { schema: { type: "object", properties: { event: { $ref: "#/components/schemas/Event" } } } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        tags: ["Events"],
        summary: "Update an event by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Event" } } },
        },
        responses: {
          200: { description: "Event updated", content: { "application/json": { schema: { type: "object" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Events"],
        summary: "Delete an event by ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Event deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/events/by-google-id/{googleEventId}": {
      put: {
        tags: ["Events"],
        summary: "Update an event by Google Calendar event ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "googleEventId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Event" } } },
        },
        responses: {
          200: { description: "Event updated", content: { "application/json": { schema: { type: "object" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        tags: ["Events"],
        summary: "Delete an event by Google Calendar event ID",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "googleEventId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Event deleted" },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Notes (Calendar) ─────────────────────────────────────────────────────
    "/notes": {
      get: {
        tags: ["Notes"],
        summary: "List calendar notes for the current user within a date range",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "from", in: "query", schema: { type: "string", format: "date" }, description: "yyyy-MM-dd, inclusive" },
          { name: "to", in: "query", schema: { type: "string", format: "date" }, description: "yyyy-MM-dd, inclusive" },
        ],
        responses: {
          200: {
            description: "Notes",
            content: {
              "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Note" } } },
            },
          },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        tags: ["Notes"],
        summary: "Create a calendar note",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["date", "body"],
                properties: {
                  date: { type: "string", format: "date", description: "yyyy-MM-dd" },
                  body: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          201: { description: "Note created", content: { "application/json": { schema: { $ref: "#/components/schemas/Note" } } } },
          400: { description: "Missing date or body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Calendar ──────────────────────────────────────────────────────────
    "/calendar/watch": {
      post: {
        tags: ["Calendar"],
        summary: "Register a Google Calendar push-notification watch channel",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["webhookUrl"],
                properties: {
                  webhookUrl: { type: "string", format: "uri", description: "Public URL Google will push notifications to" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Watch channel registered", content: { "application/json": { schema: { type: "object" } } } },
          409: { description: "Google Calendar not connected, or needs reconnecting", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/calendar/webhooks/calendar": {
      post: {
        tags: ["Calendar"],
        summary: "Google Calendar webhook receiver — syncs new/updated events (no auth required)",
        parameters: [
          { name: "x-goog-channel-id", in: "header", required: true, schema: { type: "string" } },
          { name: "x-goog-resource-state", in: "header", required: true, schema: { type: "string" } },
        ],
        responses: {
          200: { description: "Acknowledged" },
        },
      },
    },

    // ── Send Email ────────────────────────────────────────────────────────
    "/send-email": {
      post: {
        tags: ["Email"],
        summary: "Send a transactional email",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["to", "subject"],
                properties: {
                  to: { type: "string", format: "email" },
                  subject: { type: "string" },
                  text: { type: "string", description: "Plain-text body (at least one of text or html required)" },
                  html: { type: "string", description: "HTML body (at least one of text or html required)" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Email sent", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── Contact form ──────────────────────────────────────────────────────
    "/contact": {
      post: {
        tags: ["Email"],
        summary: "Send the lawyer site's contact form to the ilovelawyer inbox",
        description:
          "Public: no account needed. Limited to 5 messages an hour per address (429). Emailed as plain text to the ilovelawyer inbox (CONTACT_INBOX overrides it), with Reply-To set to the visitor. `website` is a honeypot: when filled in, nothing is sent but the answer is the same 202.",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name", "email", "subject", "message"],
                properties: {
                  name: { type: "string", maxLength: 120 },
                  email: { type: "string", format: "email" },
                  firm: { type: "string", maxLength: 160, description: "Optional" },
                  subject: { type: "string", maxLength: 160 },
                  message: { type: "string", maxLength: 5000 },
                  website: { type: "string", description: "Honeypot: leave empty" },
                },
              },
            },
          },
        },
        responses: {
          202: { description: "Sent", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          429: { description: "Too many messages from this address" },
          502: { description: "code CONTACT_SEND_FAILED: the mail server didn't take it", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── RSVP ──────────────────────────────────────────────────────────────
    "/rsvp/{eventId}": {
      post: {
        tags: ["RSVP"],
        summary: "Client RSVP to an event — notifies the lawyer by email",
        parameters: [{ name: "eventId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status", "clientEmail"],
                properties: {
                  status: { type: "string", enum: ["accepted", "declined"] },
                  clientEmail: { type: "string", format: "email" },
                  feedback: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "RSVP recorded", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          404: { description: "Event not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    // ── TTS ───────────────────────────────────────────────────────────────
    "/tts/polly": {
      post: {
        tags: ["TTS"],
        summary: "Convert text to speech using AWS Polly — returns MP3 audio",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: {
                  text: { type: "string", maxLength: 3000, example: "Ang batas ay para sa lahat." },
                  voiceId: { type: "string", default: "Joanna", example: "Joanna", description: "AWS Polly voice ID (neural engine)" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "MP3 audio stream", content: { "audio/mpeg": { schema: { type: "string", format: "binary" } } } },
          400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          502: { description: "Polly returned no audio", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },

    "/terminal/catalog": {
      get: {
        tags: ["Legal Terminal"],
        summary: "Panel catalog, presets, and SKU-gated availability",
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: "Catalog" } },
      },
    },
    "/terminal/workspaces": {
      get: {
        tags: ["Legal Terminal"],
        summary: "List saved terminal workspaces",
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: "Workspaces" } },
      },
      post: {
        tags: ["Legal Terminal"],
        summary: "Save a named workspace (preset + layout JSON)",
        security: [{ bearerAuth: [] }],
        responses: { 201: { description: "Created" } },
      },
    },
    "/my-cases/{caseId}/client-conversation": {
      get: {
        tags: ["Legal Terminal"], summary: "Resolve the assigned lawyer's client thread in this workspace",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          200: { description: "The linked thread, or null when the caller can open the case but no client is linked to it (a case they made, or a portfolio copy)", content: { "application/json": { schema: {
            type: "object", nullable: true, required: ["requestId", "claimId", "clientName", "closed", "ended"],
            properties: {
              requestId: { type: "string", format: "uuid" }, claimId: { type: "string", format: "uuid" },
              clientName: { type: "string" }, closed: { type: "boolean" }, ended: { type: "boolean" },
            },
          } } } },
          404: { description: "The case can't be opened in this workspace, or its client link is ambiguous or doesn't check out" },
        },
      },
    },
    "/my-cases/{caseId}/studio-evidence": {
      get: {
        tags: ["Legal Terminal"], summary: "List the files the engaged client shared into this case, for Studio",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "cursor", in: "query", schema: { type: "string" } },
        ],
        responses: {
          200: { description: "The shared files. engaged is false, with no items, when the caller can open the case but no client is engaged on it; the app stops polling then.", content: { "application/json": { schema: {
            type: "object", required: ["items", "nextCursor", "engaged"],
            properties: {
              items: { type: "array", items: { type: "object" } },
              nextCursor: { type: "string", nullable: true },
              engaged: { type: "boolean" },
            },
          } } } },
          404: { description: "Guest, a case that can't be opened, or an engagement that doesn't check out" },
        },
      },
    },
    "/my-cases/{caseId}/approved-handoff": {
      get: {
        tags: ["Legal Terminal"], summary: "Read the dated Korean client handoff in the lawyer's case", security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Null for an older case without a snapshot. Otherwise capturedAt, events with ordered sourceIds, and sources with confirmed notes, attribution, availability status and lawyer-owned documentId when available." }, 404: { description: "Case is inaccessible" } },
      },
    },
    "/my-cases/{caseId}/approved-handoff/retry": {
      post: {
        tags: ["Legal Terminal"], summary: "Retry one approved original against the frozen handoff", security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sourceId"], properties: { sourceId: { type: "string", format: "uuid" } } } } } },
        responses: { 200: { description: "Updated handoff with existing events and source IDs" }, 404: { description: "Case or source unavailable" }, 409: { description: "Source cannot be transferred" } },
      },
    },
    "/auth/approved-original/{caseId}/{documentId}": {
      get: {
        tags: ["Legal Terminal"], summary: "Stream an approved lawyer-owned original using the signed-in browser session",
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string" } }, { name: "documentId", in: "path", required: true, schema: { type: "string" } }, { name: "Range", in: "header", schema: { type: "string" } }, { name: "download", in: "query", schema: { type: "string", enum: ["1"] } }],
        responses: { 200: { description: "File bytes" }, 206: { description: "Single byte range" }, 401: { description: "Sign-in required" }, 404: { description: "File or case unavailable" }, 416: { description: "Invalid range" } },
      },
    },
    "/my-cases/{caseId}/snapshot": {
      get: {
        tags: ["Legal Terminal"],
        summary: "Case command snapshot for all terminal panels",
        description:
          "Only the case-outlook-related fields are documented below; the snapshot carries every other Terminal panel's data too. `case.parties[].descriptor` is included via the Party schema.",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Snapshot",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    case: { $ref: "#/components/schemas/UserCase" },
                    risks: { type: "array", items: { $ref: "#/components/schemas/CaseRisk" } },
                    outlook: {
                      allOf: [{ $ref: "#/components/schemas/CaseOutlook" }],
                      nullable: true,
                      description: "Latest outlook; null until the case's next refresh.",
                    },
                    outlookHistory: {
                      type: "array",
                      description: "Newest first, up to 20.",
                      items: { $ref: "#/components/schemas/OutlookHistoryItem" },
                    },
                    latestChangeSummary: {
                      allOf: [{ $ref: "#/components/schemas/CaseChangeSummary" }],
                      nullable: true,
                      description: "What the last analysis refresh changed, pane by pane; null until the case's first refresh after it shipped.",
                    },
                    trends: {
                      type: "object",
                      description: "12 weekly buckets for KPI tiles, oldest first. Derived from risk and document timestamps.",
                      properties: {
                        openIssues: { type: "array", items: { $ref: "#/components/schemas/WeeklyTrendPoint" } },
                        evidence: { type: "array", items: { $ref: "#/components/schemas/WeeklyTrendPoint" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/my-cases/{caseId}/change-summaries": {
      get: {
        tags: ["Legal Terminal"],
        summary: "What each analysis refresh changed, newest first",
        description:
          "One per finished refresh (manual or after a document change). `perPaneDeltas` holds one entry per tracked pane — contradictions, findings, redTeam, reconstruction, outlook — each with a `status` of changed, unchanged, skipped or failed. Readable by anyone who can open the case.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "path", required: true, schema: { type: "string" } },
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 50 } },
          { name: "day", in: "query", required: false, description: "Only this calendar day's runs (YYYY-MM-DD), read in `tz`", schema: { type: "string", format: "date" } },
          { name: "tz", in: "query", required: false, description: "The viewer's IANA time zone, e.g. Asia/Manila. Unknown or missing = UTC", schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "Change summaries",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/CaseChangeSummary" } } } },
          },
          400: { description: "day isn't a YYYY-MM-DD date" },
        },
      },
    },
    "/my-cases/{caseId}/change-summaries/days": {
      get: {
        tags: ["Legal Terminal"],
        summary: "The days the case has change summaries on, newest first",
        description: "Grouped by calendar day in the viewer's time zone — the What changed modal's date picker. Up to 366 days.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "path", required: true, schema: { type: "string" } },
          { name: "tz", in: "query", required: false, description: "The viewer's IANA time zone. Unknown or missing = UTC", schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "Days",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      day: { type: "string", format: "date" },
                      runs: { type: "integer" },
                      totalChanges: { type: "integer", description: "Summed over the day's runs; a first analysis counts none" },
                      editSessions: { type: "integer", description: "Lawyers' editing sessions that started that day" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/my-cases/{caseId}/manual-edits": {
      get: {
        tags: ["Legal Terminal"],
        summary: "One day's editing sessions: lawyers' manual edits, grouped",
        description:
          "A session is one person's edits with no gap over 30 minutes and no analysis run in between. Newest first. Each edit names its pane (a Terminal PanelId), what was edited, the action (added, edited, removed, resolved, ticked, accepted, …), the item's name when edited, and for an edit the fields it changed.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "path", required: true, schema: { type: "string" } },
          { name: "day", in: "query", required: true, schema: { type: "string", format: "date" } },
          { name: "tz", in: "query", required: false, description: "The viewer's IANA time zone. Unknown or missing = UTC", schema: { type: "string" } },
        ],
        responses: { 200: { description: "Editing sessions" }, 400: { description: "day isn't a YYYY-MM-DD date" } },
      },
    },
    "/my-cases/{caseId}/change-summaries/{summaryId}/edits-before": {
      get: {
        tags: ["Legal Terminal"],
        summary: "The lawyers' edits made between the previous run and this one",
        description: "From the previous run's save to this run's start, so edits made while the run worked aren't counted. Returns the edit count, who made them, and the earliest session.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "caseId", in: "path", required: true, schema: { type: "string" } },
          { name: "summaryId", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { 200: { description: "Edits before the run" }, 404: { description: "No such change summary on this case" } },
      },
    },
    "/my-cases/{caseId}/refresh": {
      post: {
        tags: ["Legal Terminal"],
        summary: "Re-extract pending docs, rescan contradictions, regenerate findings and outlook, promote AI timeline",
        description:
          "Queued (AiGenerationQueue / SQS) rather than run inline — returns immediately once the job is claimed. Poll GET /my-cases/{caseId}/ai-jobs/caseRefresh for completion.",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "caseId", in: "path", required: true, schema: { type: "string" } }],
        responses: { 202: { description: "Refresh queued — AiGenerationJob status (IN_PROGRESS)" } },
      },
    },
    ...clientAppPaths,
  },
};

export default swaggerSpec;
