import makeWASocket, {
  DisconnectReason,
  NewsletterMetadata,
  getContentType,
  normalizeMessageContent,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import { randomUUID } from "node:crypto";

const AUTH_STATE_DIR = ".whatsapp_auth";
const trackedSuffixes = ["@broadcast", "@newsletter"];
const filterKeywords = [
  "job",
  "hiring",
  "freelance",
  "gig",
  "internship",
  "software",
  "web",
  "app",
  "game",
  "remote",
  "technology",
  "it",
  "education",
];

const isTrackedChat = (jid: string): boolean =>
  jid !== "status@broadcast" &&
  trackedSuffixes.some((suffix) => jid.endsWith(suffix));

function extractChannelName(metadata: NewsletterMetadata): string {
  if (!metadata.thread_metadata?.name) return "";
  if (typeof metadata.thread_metadata.name === "string")
    return metadata.thread_metadata.name;

  const nameObj = metadata.thread_metadata.name as { text: string };
  if (typeof nameObj === "object" && "text" in nameObj) return nameObj.text;
  return "";
}

/**
 * Baileys ships a pino logger pinned at `info`, which hides every `debug` line
 * (`got newsletter notification`, `Processed plaintext newsletter message`,
 * `sent ack`, ...) — i.e. exactly the lines that tell you whether a channel
 * stanza ever reached the socket. Set `WA_LOG_LEVEL=debug` to unhide them.
 */
const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 } as const;
type LogLevel = keyof typeof LEVELS;
const configuredLevel = (process.env.WA_LOG_LEVEL ?? "info") as LogLevel;
const logThreshold: number = LEVELS[configuredLevel] ?? LEVELS.info;

/** Structurally matches Baileys' `ILogger` (which isn't re-exported). */
interface WaLogger {
  level: string;
  child: (extra: Record<string, unknown>) => WaLogger;
  trace: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

function makeLogger(bindings: Record<string, unknown> = {}): WaLogger {
  const emit =
    (level: LogLevel) =>
    (obj: unknown, msg?: string): void => {
      if (LEVELS[level] < logThreshold) return;

      const extra =
        typeof obj === "string"
          ? { msg: obj }
          : obj && typeof obj === "object"
            ? obj
            : {};
      const payload = {
        level: LEVELS[level],
        time: new Date().toISOString(),
        ...bindings,
        ...extra,
        ...(msg ? { msg } : {}),
      };

      try {
        const line = JSON.stringify(payload, (_key, value) =>
          value instanceof Error
            ? { message: value.message, stack: value.stack }
            : value,
        );
        (LEVELS[level] >= LEVELS.warn ? console.error : console.log)(line);
      } catch {
        console.log(`[${level}]`, msg ?? String(obj));
      }
    };

  return {
    level: configuredLevel,
    child: (extra: Record<string, unknown>) =>
      makeLogger({ ...bindings, ...extra }),
    trace: emit("trace"),
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}

/** Channel text lands in different proto fields depending on how it was typed. */
function extractPost(message: {
  message?: Parameters<typeof normalizeMessageContent>[0];
}): string | undefined {
  const content = normalizeMessageContent(message.message);
  if (!content) return undefined;

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    undefined
  );
}

let reconnectAttempts = 0;

export async function connectWhatsApp(
  onJobPost: (post: string, id: string) => void,
): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_STATE_DIR);
  const sock = makeWASocket({
    auth: state,
    syncFullHistory: true,
    logger: makeLogger({ class: "baileys" }),
  });

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) qrcode.generate(qr, { small: true });

    if (connection === "open") {
      reconnectAttempts = 0;
      console.log("WhatsApp connection opened");
      return;
    }

    if (connection !== "close") return;

    const statusCode = (lastDisconnect?.error as Boom | undefined)?.output
      ?.statusCode;
    const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
    console.log(
      "connection closed due to",
      lastDisconnect?.error,
      ", reconnecting:",
      shouldReconnect,
    );

    if (!shouldReconnect) return;

    // Tear down the dead socket first, otherwise a second `close` from it
    // stacks another reconnect on top of this one.
    sock.ev.removeAllListeners();

    reconnectAttempts += 1;
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempts, 5));
    console.log(
      `[wa] reconnecting in ${delayMs}ms (attempt ${reconnectAttempts})`,
    );
    setTimeout(() => {
      connectWhatsApp(onJobPost).catch((err) => {
        console.error("[wa] reconnect failed:", err);
      });
    }, delayMs);
  });

  sock.ev.on("messaging-history.set", ({ progress }) => {
    console.log(`sync: ${progress}`);
  });

  sock.ev.process(async (events) => {
    // One bad message must not reject the whole batch: an unhandled rejection
    // here would otherwise kill (or silently wedge) the process.
    try {
      const upsert = events["messages.upsert"];
      const history = events["messaging-history.set"];
      const messages = upsert?.messages || history?.messages || [];

      for (const message of messages) {
        const key = message.key;
        const jid = key?.remoteJid;

        if (!jid) continue;

        // Always show what actually arrived — otherwise "nothing arrives" and
        // "everything got filtered out" look identical in the logs.
        console.log(
          `[wa] upsert jid=${jid} fromMe=${!!key.fromMe} type=${upsert?.type ?? "history"} id=${key.id}`,
        );

        if (key.fromMe || !isTrackedChat(jid)) continue;

        if (jid.endsWith("@newsletter")) {
          let metadata: NewsletterMetadata | null = null;
          try {
            metadata = await sock.newsletterMetadata("jid", jid);
          } catch (err) {
            // newsletterMetadata throws (it never resolves to null on failure),
            // and the `NEW MESSAGE` log sits *after* this call — so an error
            // here used to swallow the message with no trace at all.
            console.error(
              `[wa] newsletterMetadata failed for ${jid}:`,
              err instanceof Error ? err.message : err,
            );
          }

          if (!metadata) {
            console.log(`[wa] no metadata for ${jid}, skipping`);
            continue;
          }

          const channelName = extractChannelName(metadata);
          console.log(`${channelName} - NEW MESSAGE`);

          const isRelevantChannel = filterKeywords.some((kw) =>
            channelName.toLowerCase().includes(kw),
          );
          if (!isRelevantChannel) {
            console.log(
              `  - skipped: channel "${channelName}" matches no filter keyword`,
            );
            continue;
          }

          const post = extractPost(message);
          if (!post) {
            console.log(
              `  - skipped: no text content (got ${getContentType(normalizeMessageContent(message.message)) ?? "nothing"})`,
            );
            continue;
          }

          console.log(`  - Picked [X]`);
          onJobPost(post, key.id ?? randomUUID());
        }
      }
    } catch (err) {
      console.error("[wa] failed to process events:", err);
    }
  });

  sock.ev.on("creds.update", saveCreds);
}
