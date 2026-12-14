// Settings: what Claude can see besides the page, and which local sites are
// always shared. Everything saves as you change it, and the page keeps
// itself current, so changes made in the popup show up here too.

const POLL_MS = 2000;
const UNDO_MS = 8000;

const $ = (id) => document.getElementById(id);

const DEFAULT_LABEL = /^Port \d+$/; // what the helper fills in for a blank name

let ports = [];
let connected = false;
let busy = false; // a change is being saved: don't redraw over it
let changes = 0; // so a status asked for before a change isn't drawn after it
let renderedPorts = null;

// ---- connection ----

function renderConnection(status) {
  const pill = $("status");
  pill.dataset.state = status.connectionState;
  const names = clientNames(status.mcpClients);
  const notice = $("connection-notice");
  let label;
  let problem = "";
  switch (status.connectionState) {
    case "connected":
      label = names ? `Connected to ${names}` : "Ready for Claude";
      break;
    case "host_missing":
      label = "Not set up";
      problem = "Sharepane's helper isn't installed yet, so Claude can't see anything. It takes one command.";
      break;
    case "host_error":
      label = "Not working";
      problem = status.hostError?.message || "Sharepane's helper couldn't start.";
      break;
    case "disconnected":
      label = "Restarting…";
      problem = "Sharepane's helper stopped unexpectedly. Restarting it…";
      break;
    default:
      label = "Connecting…";
  }
  pill.textContent = label;
  notice.hidden = !problem;
  notice.classList.toggle("notice--error", status.connectionState !== "disconnected");
  $("connection-text").textContent = problem;
}

// ---- what Claude can see ----

function renderCapture(status) {
  $("capture-console").checked = Boolean(status.captureConsoleLogs);
  $("capture-network").checked = Boolean(status.captureNetworkRequests);
  $("capture-screenshots").checked = Boolean(status.captureScreenshots);
}

function saveCapture() {
  return browser.runtime.sendMessage({
    type: "save_capture_settings",
    captureConsoleLogs: $("capture-console").checked,
    captureNetworkRequests: $("capture-network").checked,
  });
}

/** Runs one change at a time, without the regular refresh undoing it. */
async function change(work) {
  busy = true;
  try {
    await work();
  } finally {
    busy = false;
    changes++;
  }
}

$("capture-console").addEventListener("change", () => change(saveCapture));

// Network requests and screenshots are Firefox permissions, which have to be
// asked for first thing in the click handler. Granting one can make the
// extension restart itself; background.js reopens this page if so.
$("capture-network").addEventListener("change", (e) =>
  change(async () => {
    const sw = e.target;
    try {
      if (sw.checked) sw.checked = await browser.permissions.request({ permissions: ["webRequest"] });
      else await browser.permissions.remove({ permissions: ["webRequest"] });
    } catch (err) {
      sw.checked = false;
      console.warn("Sharepane: network permission change failed", err);
    }
    await saveCapture();
  })
);

$("capture-screenshots").addEventListener("change", (e) =>
  change(async () => {
    const sw = e.target;
    try {
      sw.checked = sw.checked
        ? await browser.permissions.request({ origins: ["<all_urls>"] })
        : !(await browser.permissions.remove({ origins: ["<all_urls>"] }));
    } catch (err) {
      sw.checked = false;
      console.warn("Sharepane: screenshot permission change failed", err);
    }
  })
);

// ---- always-shared local sites ----

const portAddress = (p) => `${p.protocol === "https" ? "https://" : ""}localhost:${p.port}`;

function renderPorts() {
  // Redraw only when something changed, so the refresh doesn't take the
  // keyboard focus off a Remove button.
  const key = JSON.stringify([ports, connected]);
  if (key === renderedPorts) return;
  renderedPorts = key;

  $("ports-empty").hidden = ports.length > 0;
  $("add-open").disabled = !connected;
  $("ports").replaceChildren(
    ...ports.map((p) => {
      const item = document.createElement("li");
      item.className = "row";
      const text = document.createElement("div");
      text.className = "port";
      const address = document.createElement("div");
      address.className = "port-address";
      address.textContent = portAddress(p);
      text.append(address);
      if (p.label && !DEFAULT_LABEL.test(p.label)) {
        const label = document.createElement("div");
        label.className = "port-label";
        label.textContent = p.label;
        text.append(label);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "link";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Stop always sharing ${portAddress(p)}`);
      remove.disabled = !connected;
      remove.addEventListener("click", () => removePort(p));
      item.append(text, remove);
      return item;
    })
  );
}

/** Saves the whole list. Returns null, or what went wrong. */
async function savePorts(next) {
  let failure = null;
  await change(async () => {
    const result = await browser.runtime.sendMessage({ type: "update_trusted_ports", ports: next });
    if (result?.ok) ports = result.trustedPorts;
    else failure = portsFailureText(result?.reason);
  });
  renderPorts();
  return failure;
}

async function removePort(port) {
  const index = ports.findIndex((p) => samePort(p, port));
  if (index < 0) return;
  const failure = await savePorts(ports.filter((_, i) => i !== index));
  if (failure) {
    showToast(failure);
    return;
  }
  showToast(`${portAddress(port)} is no longer always shared.`, async () => {
    if (ports.some((p) => samePort(p, port))) return;
    const undoFailure = await savePorts(ports.toSpliced(index, 0, port));
    if (undoFailure) showToast(undoFailure);
  });
  $("toast-undo").focus();
}

function setAddError(message) {
  $("add-error").textContent = message || "";
  $("add-port").setAttribute("aria-invalid", String(Boolean(message)));
}

function openAddForm(open) {
  $("add-form").hidden = !open;
  $("add-open").hidden = open;
  setAddError("");
  if (open) $("add-port").focus();
  else {
    $("add-form").reset();
    $("add-form").querySelector("details").open = false;
    $("add-open").focus();
  }
}

$("add-open").addEventListener("click", () => openAddForm(true));
$("add-cancel").addEventListener("click", () => openAddForm(false));
$("add-form").addEventListener("keydown", (e) => {
  if (e.key === "Escape") openAddForm(false);
});
$("add-port").addEventListener("input", () => setAddError(""));

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const typed = parsePortInput($("add-port").value);
  if (typed.error) {
    setAddError(typed.error);
    return;
  }
  const entry = {
    port: typed.port,
    protocol: typed.protocol || $("add-protocol").value,
    label: $("add-label").value.trim(),
  };
  if (ports.some((p) => samePort(p, entry))) {
    setAddError(`${portAddress(entry)} is already always shared.`);
    return;
  }
  const failure = await savePorts([...ports, entry]);
  if (failure) setAddError(failure);
  else openAddForm(false);
});

// permissions.request has to be the first await in a click handler.
$("grant-local").addEventListener("click", async () => {
  await browser.permissions.request({ origins: browser.runtime.getManifest().host_permissions }).catch(() => false);
  void refresh();
});

// ---- undo ----

let toastTimer = null;

function showToast(text, undo) {
  clearTimeout(toastTimer);
  $("toast-text").textContent = text;
  $("toast-undo").hidden = !undo;
  $("toast-undo").onclick = () => {
    $("toast").hidden = true;
    void undo();
  };
  $("toast").hidden = false;
  const expire = () => {
    // Don't take Undo away from someone who's on it.
    if ($("toast").matches(":hover")) toastTimer = setTimeout(expire, 1000);
    else $("toast").hidden = true;
  };
  toastTimer = setTimeout(expire, UNDO_MS);
}

// ---- keep current ----

async function refresh() {
  const before = changes;
  let status;
  try {
    status = await browser.runtime.sendMessage({ type: "get_status" });
  } catch {
    return; // background restarting; the next poll catches up
  }
  if (!status || busy || changes !== before) return;
  connected = status.connectionState === "connected";
  // The list comes from the helper, so keep showing the last one we had
  // while it's away.
  if (connected || ports.length === 0) ports = status.trustedPorts || [];
  renderConnection(status);
  renderCapture(status);
  renderPorts();
  $("local-access").hidden = status.localAccess !== false || ports.length === 0;
}

$("version").textContent = `Version ${browser.runtime.getManifest().version}`;

void refresh();
setInterval(refresh, POLL_MS);
