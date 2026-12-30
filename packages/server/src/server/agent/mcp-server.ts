import type {
  CallToolResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

import { z } from "zod";
import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
} from "./tools/paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog, PaseoToolResult } from "./tools/types.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

type McpToolContext = ServerContext;

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

const CORE_TOOLS = new Set([
  "render_ui",
  "speak",
  "list_agents",
  "get_agent_status",
  "create_agent",
  "send_agent_prompt",
  "request_terminal_control",
  "request_user_command",
  "request_secure_terminal_input",
]);
const SEARCH = "paseo_tool_search";
const CALL = "paseo_tool_call";

function createProgressNotifier(context?: McpToolContext): (() => void) | undefined {
  const progressToken = context?.mcpReq?._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  let progress = 0;
  return () => {
    progress += 1;
    void context!.mcpReq
      .notify({ method: "notifications/progress", params: { progressToken, progress } })
      .catch(() => {});
  };
}

function addDeferredTools(server: McpServer, catalog: PaseoToolCatalog): void {
  const deferred = [...catalog.tools.values()].filter((tool) => !CORE_TOOLS.has(tool.name));
  const names = new Set(deferred.map((tool) => tool.name));
  server.registerTool(
    SEARCH,
    {
      description:
        "Find available Paseo tools by name, group or description. Use the returned input schema when calling paseo_tool_call.",
      inputSchema: z.object({ query: z.string().max(256).default("") }),
    },
    ({ query }) => {
      const normalized = query.toLowerCase().trim();
      const words = normalized.split(/\s+/);
      const exact = deferred.find((tool) => tool.name === normalized);
      const matches = exact
        ? [exact]
        : deferred.filter((tool) => {
            const searchable = `${tool.name} ${tool.group} ${tool.description}`.toLowerCase();
            return words.every((word) => searchable.includes(word));
          });
      const tools = matches.slice(0, 8).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: serializePaseoToolInputParameters(tool),
      }));
      return toMcpToolResult({ content: [], structuredContent: { tools } });
    },
  );
  server.registerTool(
    CALL,
    {
      description:
        "Call a Paseo tool found by paseo_tool_search. Use the same caller and tool policy as a direct Paseo MCP call.",
      inputSchema: z.object({
        name: z.string().max(128),
        arguments: z.record(z.string(), z.unknown()).default({}),
      }),
    },
    async ({ name, arguments: args }, context) => {
      if (!names.has(name) || name === SEARCH || name === CALL) {
        return toMcpToolResult({
          isError: true,
          content: [{ type: "text", text: `Unavailable deferred Paseo tool: ${name}` }],
        });
      }
      return toMcpToolResult(
        await catalog.executeTool(name, args, {
          signal: context?.mcpReq?.signal,
          notifyProgress: createProgressNotifier(context),
        }),
      );
    },
  );
}

export async function createAgentMcpServer(
  options: AgentMcpServerOptions,
  exposure?: { deferTools?: boolean },
): Promise<McpServer> {
  return createPaseoMcpServer(
    await createPaseoToolCatalog(options),
    {
      name: "agent-mcp",
      version: "2.0.0",
    },
    exposure,
  );
}

/** An MCP server that serves exactly the tools in `catalog`, even when it has none. */
export async function createPaseoMcpServer(
  catalog: PaseoToolCatalog,
  info: { name: string; version: string },
  exposure?: { deferTools?: boolean },
): Promise<McpServer> {
  const { McpServer } = await import("@modelcontextprotocol/server");
  // Declaring the capability up front keeps tools/list answering with an empty list.
  const server = new McpServer(info, { capabilities: { tools: {} } });

  const deferTools = exposure?.deferTools === true;
  if (deferTools) addDeferredTools(server, catalog);
  for (const tool of catalog.tools.values()) {
    if (deferTools && !CORE_TOOLS.has(tool.name)) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema: tool.inputSchema as StandardSchemaWithJSON,
      },
      async (args: unknown, context?: McpToolContext) =>
        toMcpToolResult(
          await catalog.executeTool(tool.name, args, {
            signal: context?.mcpReq?.signal,
            notifyProgress: createProgressNotifier(context),
          }),
        ),
    );
  }

  return server;
}
