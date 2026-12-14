import type { Duplex } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ExtensionBridge } from "./extensionBridge.js";
import type { TabRegistry } from "./tabSessions.js";
import { SharepaneError } from "./types.js";
import { VERSION } from "./version.js";

export interface McpDeps {
  tabRegistry: TabRegistry;
  extensionBridge: ExtensionBridge;
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errResult(err: unknown): CallToolResult {
  if (err instanceof SharepaneError) {
    return { content: [{ type: "text", text: JSON.stringify(err.toJSON()) }], isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: JSON.stringify({ error: { code: "CAPTURE_FAILED", message } }) }],
    isError: true,
  };
}

/**
 * Builds the MCP server exposing Sharepane's five tools. All read-only, by
 * design (blueprint Section 3): there is deliberately no tool that lets a
 * client grant itself access to a new tab — only a click in the extension's
 * popup does that.
 */
const TAB_ID_ARG = z
  .number()
  .optional()
  .describe(
    "Optional. Defaults to the shared tab the user is looking at (or the only shared tab). IDs come from list_allowed_tabs."
  );

export function buildMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: "sharepane", version: VERSION });
  const { tabRegistry, extensionBridge } = deps;

  /** Which tab a call acted on, echoed in every result so a defaulted
   * tabId is never ambiguous. */
  const tabInfo = (tabId: number) => {
    const tab = tabRegistry.get(tabId);
    return { tabId, title: tab?.title, url: tab?.url };
  };

  server.registerTool(
    "list_allowed_tabs",
    {
      title: "List allowed tabs",
      description:
        "Lists the browser tabs the user has shared — either via the extension's Share with Claude switch, or automatically because they're on a trusted local dev-server port (e.g. VS Code Live Server). `active: true` marks the one the user is looking at; the other tools default to it.",
    },
    async () => {
      const activeTabId = tabRegistry.getActiveTabId();
      const tabs = tabRegistry.list().map((t) => ({
        tabId: t.tabId,
        title: t.title,
        url: t.url,
        origin: new URL(t.url).origin,
        source: t.source,
        active: t.tabId === activeTabId,
        connectedAt: t.connectedAt,
      }));
      return ok({ tabs });
    }
  );

  server.registerTool(
    "get_page_content",
    {
      title: "Get page content",
      description: "Reads the live HTML or visible text of a shared tab.",
      inputSchema: {
        tabId: TAB_ID_ARG,
        mode: z.enum(["html", "text"]).describe("\"html\" for the full DOM, \"text\" for visible text only."),
      },
    },
    async ({ tabId: requestedTabId, mode }) => {
      let tabId: number;
      try {
        tabId = tabRegistry.resolveTab(requestedTabId);
      } catch (err) {
        return errResult(err);
      }
      try {
        const result = await extensionBridge.requestContent(tabId, mode);
        return ok({
          ...tabInfo(tabId),
          capturedAt: new Date().toISOString(),
          content: result.content,
          truncated: result.truncated,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    "screenshot_tab",
    {
      title: "Screenshot tab",
      description:
        "Captures a screenshot of a shared tab, even if it's not the active tab. By default it captures what's " +
        "visible. fullPage: true captures the whole page, top to bottom, as several images about one screen tall " +
        "each, in order; selector captures just one element. Both render the page without scrolling it, so images " +
        "that only load when scrolled into view may be blank, and content that scrolls inside an element (not the " +
        "page) only shows its visible part. Long pages are cut off after 10 images; the result then gives nextY to " +
        "continue from.",
      inputSchema: {
        tabId: TAB_ID_ARG,
        fullPage: z.boolean().optional().describe("Capture the whole page instead of just the visible part."),
        selector: z
          .string()
          .optional()
          .describe('A CSS selector, e.g. "#checkout-form" or "header nav". Captures only the first matching element.'),
        fromY: z
          .number()
          .min(0)
          .optional()
          .describe("With fullPage: where to start, in CSS pixels from the top. Use nextY from a cut-off result."),
        fullResolution: z
          .boolean()
          .optional()
          .describe(
            "Capture at the display's pixel density (2× on most Macs): sharper, but 4× the pixels. Off by default: one image pixel per CSS pixel."
          ),
        format: z.enum(["png", "jpeg"]).optional().describe("Defaults to png. jpeg is smaller for photo-heavy pages."),
      },
    },
    async ({ tabId: requestedTabId, fullPage, selector, fromY, fullResolution, format }) => {
      if (fullPage && selector !== undefined) {
        return errResult(new SharepaneError("INVALID_ARGUMENTS", "Use fullPage or selector, not both."));
      }
      if (fromY !== undefined && !fullPage) {
        return errResult(new SharepaneError("INVALID_ARGUMENTS", "fromY only applies with fullPage: true."));
      }
      if (selector !== undefined && selector.trim() === "") {
        return errResult(new SharepaneError("INVALID_ARGUMENTS", "selector is empty."));
      }
      let tabId: number;
      try {
        tabId = tabRegistry.resolveTab(requestedTabId);
      } catch (err) {
        return errResult(err);
      }
      if (tabRegistry.isAllowed(tabId) && !tabRegistry.getCaptureSettings().screenshots) {
        return errResult(
          new SharepaneError(
            "CAPTURE_DISABLED",
            "Screenshots are turned off in the Sharepane extension. The user can turn on Screenshots in its toolbar popup or settings. Firefox requires all-sites access for screenshots, so they're a separate opt-in. get_page_content still works.",
            tabId
          )
        );
      }
      const area =
        selector !== undefined
          ? ({ kind: "element", selector } as const)
          : fullPage
            ? ({ kind: "fullPage", ...(fromY !== undefined ? { fromY } : {}) } as const)
            : ({ kind: "viewport" } as const);
      const imageFormat = format ?? "png";
      try {
        const result = await extensionBridge.requestScreenshot(tabId, {
          format: imageFormat,
          area,
          scale: fullResolution ? "device" : "normal",
        });
        // An extension before 0.3.0 sends one visible-area image and ignores
        // the area and scale it was asked for.
        const legacy = !result.tiles;
        const tiles = result.tiles ?? [{ imageBase64: result.imageBase64 ?? "", width: result.width ?? 0, height: result.height ?? 0, y: null }];
        const notes: string[] = [];
        if (legacy && area.kind !== "viewport") {
          notes.push(
            "This version of the Sharepane extension can only capture the visible part of the page, so that's what this is. Updating the extension adds full-page and element screenshots."
          );
        }
        if (result.truncated) {
          notes.push(`Cut off after ${tiles.length} images. Call again with fullPage: true and fromY: ${result.nextY} for the rest.`);
        }
        if (area.kind === "fullPage" && result.viewportHeight !== undefined && (result.pageHeight ?? 0) <= result.viewportHeight) {
          notes.push("The page itself doesn't scroll. If its content scrolls inside an element, only that element's visible part can be captured.");
        }
        const mimeType = imageFormat === "jpeg" ? "image/jpeg" : "image/png";
        // Each image has to be its own `type: "image"` content block: an MCP
        // client only shows base64 bytes as a picture the model can see when
        // they arrive this way, not inside a JSON text blob.
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...tabInfo(tabId),
                capturedAt: new Date().toISOString(),
                area: legacy ? "viewport" : area.kind,
                ...(selector !== undefined ? { selector } : {}),
                ...(result.pageWidth !== undefined ? { pageWidth: result.pageWidth, pageHeight: result.pageHeight } : {}),
                images: tiles.map((t, index) => ({ index, width: t.width, height: t.height, ...(t.y !== null ? { y: t.y } : {}) })),
                ...(result.truncated ? { truncated: true, nextY: result.nextY } : {}),
                ...(notes.length ? { note: notes.join(" ") } : {}),
              }),
            },
            ...tiles.map((t) => ({ type: "image" as const, data: t.imageBase64, mimeType })),
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    "get_console_logs",
    {
      title: "Get console logs",
      description:
        "Returns recently captured console output (log/warn/error/info/debug) for an allowed tab, including uncaught exceptions, unhandled promise rejections and failed resource loads (level \"error\", with `kind` saying which).",
      inputSchema: {
        tabId: TAB_ID_ARG,
        since: z.string().optional().describe("ISO 8601 timestamp; only entries at or after this time."),
        levels: z.array(z.string()).optional().describe("Filter to these console levels only."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Return only the most recent N matching entries. Entries are always ordered oldest first."),
      },
    },
    async ({ tabId: requestedTabId, since, levels, limit }) => {
      let tabId: number;
      try {
        tabId = tabRegistry.resolveTab(requestedTabId);
      } catch (err) {
        return errResult(err);
      }
      if (!tabRegistry.isAllowed(tabId)) {
        return errResult(new SharepaneError("TAB_NOT_ALLOWED", `Tab ${tabId} is not on the allow-list.`, tabId));
      }
      if (!tabRegistry.getCaptureSettings().consoleLogs) {
        return errResult(
          new SharepaneError(
            "CAPTURE_DISABLED",
            "Console logs are turned off in the Sharepane extension, so nothing has been recorded. The user can turn them on in its toolbar popup or settings. This does not mean the page has no console output.",
            tabId
          )
        );
      }
      const entries = tabRegistry.getConsoleLogs(tabId, { since, levels, limit });
      return ok({ ...tabInfo(tabId), entries });
    }
  );

  server.registerTool(
    "get_network_requests",
    {
      title: "Get network requests",
      description:
        "Returns recently observed network requests for an allowed tab, including failed requests (`error` set, no `statusCode`) and redirect hops (`redirectUrl` set). Credential header values (Authorization, Cookie, Set-Cookie, API-key/token/CSRF headers) are always redacted.",
      inputSchema: {
        tabId: TAB_ID_ARG,
        since: z.string().optional().describe("ISO 8601 timestamp; only entries at or after this time."),
        urlFilter: z.string().optional().describe("Case-insensitive substring match against the request URL."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Return only the most recent N matching entries. Entries are always ordered oldest first."),
      },
    },
    async ({ tabId: requestedTabId, since, urlFilter, limit }) => {
      let tabId: number;
      try {
        tabId = tabRegistry.resolveTab(requestedTabId);
      } catch (err) {
        return errResult(err);
      }
      if (!tabRegistry.isAllowed(tabId)) {
        return errResult(new SharepaneError("TAB_NOT_ALLOWED", `Tab ${tabId} is not on the allow-list.`, tabId));
      }
      if (!tabRegistry.getCaptureSettings().networkRequests) {
        return errResult(
          new SharepaneError(
            "CAPTURE_DISABLED",
            "Network requests are turned off in the Sharepane extension, so nothing has been recorded. The user can turn them on in its toolbar popup or settings. This does not mean the page made no requests.",
            tabId
          )
        );
      }
      const entries = tabRegistry.getNetworkRequests(tabId, { since, urlFilter, limit });
      return ok({ ...tabInfo(tabId), entries });
    }
  );

  return server;
}

/**
 * Serves one MCP session over a duplex stream (a Unix-socket connection, in
 * the host). Newline-delimited JSON-RPC, exactly as MCP's stdio transport
 * frames it, so a client process can simply pipe its own stdin/stdout to the
 * socket. There is no auth check here: the socket file is only reachable by
 * the user who owns it (see host.ts).
 */
export async function serveMcpOnStream(
  deps: McpDeps,
  stream: Duplex,
  onClientName?: (name: string | undefined) => void
): Promise<void> {
  const server = buildMcpServer(deps);
  if (onClientName) {
    server.server.oninitialized = () => onClientName(server.server.getClientVersion()?.name);
  }
  const transport = new StdioServerTransport(stream, stream);
  stream.on("close", () => {
    void server.close();
  });
  stream.on("error", () => {
    // A client vanishing mid-write is normal; "close" follows and cleans up.
  });
  await server.connect(transport);
}
