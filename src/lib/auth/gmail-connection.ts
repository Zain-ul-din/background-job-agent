import { eq } from "drizzle-orm";
import { db } from "../db";
import { oAuthSessionsTable } from "../db/schema";
import { googleOAuth } from "./google-oauth";

let waiting: { promise: Promise<void>; resolve: () => void } | null = null;

/** Google rejects an expired or revoked refresh token with `invalid_grant`. */
function isLoginExpired(err: unknown): boolean {
  return err instanceof Error && err.message.includes("invalid_grant");
}

function printReconnectMessage(steps: string[]) {
  console.error(
    [
      "",
      "\x1b[31m==================== GMAIL IS NOT CONNECTED ====================",
      "Application emails cannot be sent: the Google login is missing,",
      "expired or revoked.",
      "",
      ...steps,
      "================================================================\x1b[0m",
      "",
    ].join("\n"),
  );
}

const signInUrl = () =>
  `${process.env.BASE_URL || "http://localhost:3010"}/auth/google`;

async function isGmailConnected(): Promise<boolean> {
  const [session] = await db
    .select()
    .from(oAuthSessionsTable)
    .where(eq(oAuthSessionsTable.provider, "google"))
    .limit(1);
  if (!session) return false;

  try {
    // No access token is passed, which forces a refresh: a cached access token
    // can look fine while the refresh token behind it is already dead.
    googleOAuth.setCredentials({ refresh_token: session.refresh_token });
    await googleOAuth.getAccessToken();
    return true;
  } catch (err) {
    if (isLoginExpired(err)) return false;
    // Being offline says nothing about the login, so don't ask to reconnect.
    console.warn("Could not verify the Gmail login:", err);
    return true;
  }
}

/**
 * Resolves once Gmail is usable. The process stays up while it waits because
 * the sign-in page is served by this same app.
 */
export async function waitForGmailConnection(): Promise<void> {
  if (await isGmailConnected()) return;

  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  waiting = { promise, resolve };

  printReconnectMessage([
    `Sign in here: ${signInUrl()}`,
    "Job sources will start once you are connected.",
  ]);
  await promise;
  console.log("Gmail connected.");
}

export function notifyGmailConnected() {
  waiting?.resolve();
  waiting = null;
}

/** Stops the app when the login died, instead of losing every application. */
export function exitIfLoginExpired(err: unknown) {
  // Already asking for a sign-in: exiting would take the sign-in page down.
  if (!isLoginExpired(err) || waiting) return;

  printReconnectMessage([
    "Stopping the app. Start it again with `pnpm dev`, then sign in at:",
    signInUrl(),
  ]);
  process.exit(1);
}
