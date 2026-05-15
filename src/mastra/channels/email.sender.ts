import nodemailer, { Transporter } from "nodemailer";
import { log } from "../lib/logger.js";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface SendEmailParams {
  from: string;
  to: string;
  subject: string;
  /** Si true, no se antepone "Re: " al subject (emails nuevos, cotizaciones). */
  subjectAsIs?: boolean;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    contentType?: string;
  }>;
}

const transporters = new Map<string, Transporter>();

function getTransporter(config: SmtpConfig): Transporter {
  const key = config.user;

  if (!transporters.has(key)) {
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: {
        user: config.user,
        pass: config.pass,
      },
      pool: true,
      maxConnections: 3,
      maxMessages: 100,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });

    transporters.set(key, transporter);
  }

  return transporters.get(key)!;
}

export async function sendEmail(
  params: SendEmailParams,
  config: SmtpConfig,
): Promise<void> {
  const transporter = getTransporter(config);
  const subject =
    params.subjectAsIs === true
      ? params.subject
      : /^re:/i.test(params.subject)
        ? params.subject
        : `Re: ${params.subject}`;

  try {
    const info = await transporter.sendMail({
      from: params.from,
      to: params.to,
      subject,
      text: params.text,
      html: params.html,
      ...(params.attachments?.length
        ? {
            attachments: params.attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              contentType: a.contentType ?? "application/pdf",
            })),
          }
        : {}),
      ...(params.inReplyTo && {
        inReplyTo: params.inReplyTo,
        references: params.references
          ? `${params.references} ${params.inReplyTo}`
          : params.inReplyTo,
      }),
    });

    log("info", "email_sent", {
      to: params.to,
      subject,
      messageId: info.messageId,
    });
  } catch (err) {
    log("error", "email_send_error", {
      to: params.to,
      subject,
      error: (err as Error).message,
    });
    throw err;
  }
}

export async function verifySmtp(config: SmtpConfig): Promise<boolean> {
  const transporter = getTransporter(config);

  try {
    await transporter.verify();
    log("info", "smtp_verified", { host: config.host, user: config.user });
    return true;
  } catch (err) {
    log("error", "smtp_verify_error", {
      host: config.host,
      user: config.user,
      error: (err as Error).message,
    });
    return false;
  }
}

export function closeAllTransporters(): void {
  for (const [user, transporter] of transporters.entries()) {
    transporter.close();
    log("info", "smtp_transporter_closed", { user });
  }
  transporters.clear();
}
