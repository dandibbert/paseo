import type { McpToolIdentity } from "./agent-types.js";

const TOOL_TOKEN_REGEX = /[a-z0-9]+/g;
const STANDARD_NAMESPACE_SEPARATOR_REGEX = /[.:/]/;

export function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

export function tokenizeToolName(name: string): string[] {
  const normalized = normalizeToolName(name);
  return normalized.match(TOOL_TOKEN_REGEX) ?? [];
}

export function getToolLeafName(name: string): string | null {
  const tokens = tokenizeToolName(name);
  return tokens.length > 0 ? tokens[tokens.length - 1] : null;
}

export function isSpeakToolName(name: string): boolean {
  return getToolLeafName(name) === "speak";
}

export function isLikelyNamespacedToolName(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (STANDARD_NAMESPACE_SEPARATOR_REGEX.test(normalized)) {
    return true;
  }
  if (!normalized.includes("__")) {
    return false;
  }

  // Keep `__` handling strict to avoid false positives on arbitrary custom names.
  const segments = normalized.split("__").filter((segment) => segment.length > 0);
  if (segments.length >= 3) {
    return true;
  }
  if (segments.length === 2 && segments[1].includes("_")) {
    return true;
  }
  return false;
}

function isPaseoServerName(server: string): boolean {
  const normalized = normalizeToolName(server);
  return normalized === "paseo" || normalized.startsWith("paseo_");
}

/** `mcp` decides when the call carries it; the name is read for calls recorded without it. */
export function isPaseoToolName(name: string, mcp?: McpToolIdentity): boolean {
  const normalized = normalizeToolName(mcp ? mcp.tool : name);
  if (isSpeakToolName(normalized)) {
    return false;
  }
  return getPaseoToolLeafName(name, mcp) !== null;
}

export function getPaseoToolLeafName(name: string, mcp?: McpToolIdentity): string | null {
  if (mcp) {
    return isPaseoServerName(mcp.server) ? normalizeToolName(mcp.tool) : null;
  }
  const normalized = normalizeToolName(name);
  if (normalized.includes("__")) {
    const segments = normalized.split("__").filter((s) => s.length > 0);
    if (segments.length >= 3 && segments[0] === "mcp" && isPaseoServerName(segments[1])) {
      return segments.slice(2).join("__");
    }
    return null;
  }
  if (normalized.includes(".")) {
    const [firstSegment, ...rest] = normalized.split(".");
    return isPaseoServerName(firstSegment) ? rest.join(".") : null;
  }
  return null;
}

// render_ui arrives as a bare native tool, an OpenCode-style `paseo_` tool, or a
// namespaced MCP tool (`mcp__paseo__render_ui`, `paseo.render_ui`).
export function isRenderUiToolName(name: string): boolean {
  const normalized = normalizeToolName(name);
  return (
    normalized === "render_ui" ||
    normalized === "paseo_render_ui" ||
    getPaseoToolLeafName(normalized) === "render_ui"
  );
}

export function isTerminalControlToolName(name: string, mcp?: McpToolIdentity): boolean {
  const normalized = normalizeToolName(name);
  return (
    normalized === "request_terminal_control" ||
    normalized === "paseo_request_terminal_control" ||
    getPaseoToolLeafName(name, mcp) === "request_terminal_control"
  );
}

export function isUserCommandToolName(name: string, mcp?: McpToolIdentity): boolean {
  const normalized = normalizeToolName(name);
  return (
    normalized === "request_user_command" ||
    normalized === "paseo_request_user_command" ||
    getPaseoToolLeafName(name, mcp) === "request_user_command"
  );
}

export function isLikelyExternalToolName(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) {
    return false;
  }
  if (isSpeakToolName(normalized)) {
    return true;
  }
  return isLikelyNamespacedToolName(normalized);
}
