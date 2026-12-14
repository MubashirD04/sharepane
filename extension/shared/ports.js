// Always-shared local ports, as the popup and settings both edit them. The
// list itself lives with the helper; both pages send back the whole list.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** { port, protocol } for a page on this computer, or null for any other. */
function localPortOf(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!LOCAL_HOSTS.has(url.hostname)) return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const protocol = url.protocol === "https:" ? "https" : "http";
  return { port: url.port ? Number(url.port) : protocol === "https" ? 443 : 80, protocol };
}

const samePort = (a, b) => a.port === b.port && a.protocol === b.protocol;

/** What someone typed as a port: "5173", "localhost:5173" or a full local
 * address. Returns { port, protocol } (protocol only if they gave one), or
 * { error } to show them. */
function parsePortInput(raw) {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const port = Number(text);
    return port >= 1 && port <= 65535 ? { port } : { error: "Ports go from 1 to 65535." };
  }
  const hasScheme = /^https?:\/\//i.test(text);
  const local = text && localPortOf(hasScheme ? text : `http://${text}`);
  if (local) return hasScheme ? local : { port: local.port };
  return { error: "Enter a port number, like 5173, or a localhost address." };
}

function portsFailureText(reason) {
  switch (reason) {
    case "not_connected":
      return "Sharepane isn't connected right now, so nothing changed.";
    case "timeout":
      return "Sharepane's helper didn't answer in time. Try again in a moment.";
    default:
      return "That didn't save. Try again.";
  }
}
