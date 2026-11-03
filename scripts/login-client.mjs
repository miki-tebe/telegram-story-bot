import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { Logger, LogLevel } from "teleproto/extensions/Logger";

export function normalizePhone(value) {
  const number = value.trim().replace(/[\s()-]/g, "");
  const international = number.startsWith("+") ? number : `+${number}`;
  return /^\+[1-9]\d{6,14}$/.test(international) ? international : null;
}

export function createLoginClient(apiId, apiHash) {
  return new TelegramClient(new StringSession(""), apiId, apiHash, {
    baseLogger: new Logger(LogLevel.NONE), connectionRetries: 1, timeout: 10,
    // teleproto counts the first request as an attempt. A DC redirect needs
    // another attempt before it can switch DC and resend auth.sendCode.
    autoReconnect: false, requestRetries: 5, floodSleepThreshold: 0,
  });
}

export function createLoginErrorHandler(report = console.error) {
  let passwordFailures = 0;
  return (error) => {
    if (error?.errorMessage === "PASSWORD_HASH_INVALID" && ++passwordFailures < 3) {
      report("That two-step verification password didn't match. Please try again (typing is hidden).");
      // teleproto retries the password step when onError returns false.
      return false;
    }
    throw error;
  };
}
