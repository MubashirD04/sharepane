// How connected Claude apps are named on screen. They introduce themselves
// to the helper by these ids; one we don't know is shown as it is.

const CLIENT_NAMES = { "claude-code": "Claude Code", "claude-ai": "Claude Desktop" };

/** "Claude Code and Claude Desktop", or "" when none are connected. */
function clientNames(clients) {
  const names = [...new Set((clients || []).map((c) => CLIENT_NAMES[c] || c))];
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
}
