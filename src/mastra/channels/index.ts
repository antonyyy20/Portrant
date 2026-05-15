export type {
  EmailHandler,
  ImapConfig,
  ParsedAttachment,
  ParsedEmail,
} from "./imap.poller.js";
export {
  startAllPollers,
  startPoller,
  stopAllPollers,
  stopPoller,
} from "./imap.poller.js";
export type { SendEmailParams, SmtpConfig } from "./email.sender.js";
export { closeAllTransporters, sendEmail, verifySmtp } from "./email.sender.js";
