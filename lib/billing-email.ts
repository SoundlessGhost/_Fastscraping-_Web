import "server-only";
import { Resend } from "resend";
import { COMPANY } from "@/lib/company";

/// Billing notices. An email that fails to send must never undo or block a
/// payment, so these log and carry on.
async function send(to: string, subject: string, text: string, replyTo?: string): Promise<void> {
  if (process.env.NODE_ENV !== "production" && process.env.AUTH_EMAIL_DEV_LOG === "1") {
    console.log(`\n[billing-email:DEV] to=${to} :: ${subject}\n${text}\n`);
    return;
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) return;
  try {
    const { error } = await new Resend(key).emails.send({
      from: process.env.CONTACT_FROM ?? "Fastscraping <notes@fastscraping.com>",
      to,
      subject,
      text,
      ...(replyTo ? { replyTo } : {}),
    });
    if (error) console.error("[billing-email] resend error", error);
  } catch (e) {
    console.error("[billing-email] failed", e);
  }
}

export function notifyTeam(subject: string, text: string): Promise<void> {
  return send(process.env.BILLING_NOTIFY_TO ?? process.env.CONTACT_TO ?? COMPANY.email, subject, text);
}

export function notifyClient(to: string, subject: string, text: string): Promise<void> {
  return send(to, subject, `${text}\n\nBilling: https://www.fastscraping.com/dashboard/billing\nQuestions? Reply to this email.\n\nFastscraping`, COMPANY.supportEmail);
}
