import { SendMailOptions, createTransport, getTestMessageUrl } from "nodemailer";
import { LOGO_CID, LOGO_PATH } from "./template";
import { MAILER_FROM, MAILER_TRANSPORT_HOST, MAILER_TRANSPORT_PORT, MAILER_TRANSPORT_SECURE, MAILER_EMAIL, MAILER_PASSWORD, isDev } from "../config";

export async function sendEmail({ to, subject, text, html, messageId, timeoutMs, replyTo }: {
  to: string; subject: string; text?: string; html?: string; messageId?: string; timeoutMs?: number;
  /** Where a reply goes instead of the platform's address: the visitor who wrote a contact form. */
  replyTo?: string;
}): Promise<string> {
  const transporter = createTransport({
    host: MAILER_TRANSPORT_HOST,
    port: MAILER_TRANSPORT_PORT,
    secure: MAILER_TRANSPORT_SECURE,
    ...(timeoutMs && { connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs }),
    auth: {
      user: MAILER_EMAIL,
      pass: MAILER_PASSWORD,
    },
  });

  const from = MAILER_FROM;
  const mailOptions: SendMailOptions = {
    from: isDev ? `[TEST] ilovelawyer <${from}>` : `ilovelawyer <${from}>`,
    to,
    ...(messageId && { messageId }),
    ...(replyTo && { replyTo }),
    subject: isDev ? `[TEST] ${subject}` : subject,
  };

  if (text) {
    mailOptions.text = text;
  }

  if (html) {
    mailOptions.html = html;
    if (html.includes(`cid:${LOGO_CID}`)) {
      mailOptions.attachments = [{ filename: "ilovelawyer-logo.png", path: LOGO_PATH, cid: LOGO_CID }];
    }
  }

  try {
    const info = await transporter.sendMail(mailOptions);

    if (isDev) {
      const previewUrl = getTestMessageUrl(info);
      if (previewUrl) console.log(`[mailer] Preview email: ${previewUrl}`);
    }

    return Promise.resolve("Email sent successfully");
  } catch (error) {
    return Promise.reject(error);
  }
}
