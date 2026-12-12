import nodemailer from "nodemailer";

/**
 * Sends the export by email through Gmail SMTP from the owner's own account
 * (an app password in .env), so no third-party mail service sees the data (D-025).
 */

export interface ExportEmail {
  to: string;
  filename: string;
  csv: string;
  rows: number;
  /** e.g. "13 Dec 2026" */
  dateLabel: string;
}

export interface Mailer {
  sendExport(mail: ExportEmail): Promise<void>;
}

/** The part of a nodemailer transport we use; tests pass a fake. */
export interface MailTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    attachments: { filename: string; content: string; contentType: string }[];
  }): Promise<unknown>;
}

export function createMailer(transport: MailTransport, from: string): Mailer {
  return {
    async sendExport(mail) {
      await transport.sendMail({
        from: `Cashlit <${from}>`,
        to: mail.to,
        // Subject and body carry no amounts or categories: only the attachment does.
        subject: `Cashlit export · ${mail.dateLabel}`,
        text: [
          `Your Cashlit export is attached (${mail.rows} ${mail.rows === 1 ? "entry" : "entries"}).`,
          "",
          "Amounts are in rupees, times in IST. Undone entries are not included.",
          "Delete this email once you've saved the file.",
        ].join("\n"),
        attachments: [
          { filename: mail.filename, content: mail.csv, contentType: "text/csv; charset=utf-8" },
        ],
      });
    },
  };
}

/** Gmail over implicit TLS (port 465). Returns null when SMTP isn't configured. */
export function createGmailMailer(user?: string, appPassword?: string): Mailer | null {
  if (!user || !appPassword) return null;
  const transport = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass: appPassword },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    logger: false,
  });
  return createMailer(transport, user);
}
