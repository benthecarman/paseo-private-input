import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";

export function isRequestSecretToolName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === "request_secret" || /(?:__|\.|\/|:)request_secret$/.test(trimmed);
}

/**
 * Hides the raw `request_secret` tool call row once it is running or completed so the inline
 * private input card is the single representation in the chat timeline. Failed tool calls stay
 * visible for troubleshooting.
 */
export const transformRequestSecretToolCall: PluginTimelineTransformerContribution<"tool_call">["transform"] =
  ({ item }) => {
    if (!isRequestSecretToolName(item.name)) return undefined;
    if (item.status === "failed") return undefined;
    return { items: [] };
  };
