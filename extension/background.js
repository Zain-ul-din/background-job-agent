// If you change the port, also change `host_permissions` in manifest.json.
const AGENT_URL = "http://localhost:3010";
const MENU_ID = "send-to-background-agent";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID,
    title: "Send to background agent",
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;

  try {
    const post = await getSelectedText(info, tab);
    await sendToAgent(post);
    notify("Sent to background agent", post.slice(0, 120));
  } catch (err) {
    console.error(err);
    notify("Could not send the job", err.message);
  }
});

/**
 * Reads the selection from the page because `info.selectionText` drops line
 * breaks, which could glue a recruiter's email to the word on the next line.
 */
async function getSelectedText(info, tab) {
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [info.frameId ?? 0] },
      func: () => window.getSelection().toString(),
    });
    if (injection.result?.trim()) return injection.result.trim();
  } catch {
    // Pages that block scripts (PDF viewer, Chrome Web Store).
  }
  return info.selectionText.trim();
}

async function sendToAgent(post) {
  let res;
  try {
    res = await fetch(`${AGENT_URL}/process`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ post, id: await postId(post) }),
    });
  } catch {
    throw new Error("The agent is not running. Start it with `pnpm dev`.");
  }
  if (!res.ok) throw new Error(`The agent returned an error (${res.status}).`);
}

/** Same text, same id: sending a post twice won't email the recruiter twice. */
async function postId(post) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(post),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `ext-${hex.slice(0, 32)}`;
}

function notify(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: "icon.png",
    title,
    message,
  });
}
