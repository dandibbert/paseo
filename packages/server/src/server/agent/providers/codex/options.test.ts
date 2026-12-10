import { describe, expect, it } from "vitest";
import { approveAutoApprovedPaseoTools } from "./options.js";

describe("approveAutoApprovedPaseoTools", () => {
  it("approves the auto-approved Paseo tools on the Paseo MCP server and keeps its connection config", () => {
    expect(
      approveAutoApprovedPaseoTools({
        paseo: { url: "http://127.0.0.1:6767/mcp/agents" },
        other: { command: "other-mcp" },
      }),
    ).toEqual({
      paseo: {
        url: "http://127.0.0.1:6767/mcp/agents",
        // Outlasts a secure input request, which waits for a human for up to ten minutes.
        tool_timeout_sec: 660,
        tools: {
          render_ui: { approval_mode: "approve" },
          request_terminal_control: { approval_mode: "approve" },
          request_user_command: { approval_mode: "approve" },
        },
      },
      other: { command: "other-mcp" },
    });
  });

  it("leaves configs without the Paseo MCP server unchanged", () => {
    const servers = { other: { command: "other-mcp" } };
    expect(approveAutoApprovedPaseoTools(servers)).toBe(servers);
  });
});
