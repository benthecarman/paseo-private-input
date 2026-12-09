import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  SECRET_REQUEST_TIMELINE_KIND,
  SECRET_REQUEST_TIMELINE_VERSION,
  createManualSecretRequestRpc,
  secretRequestTimelineDataSchema,
} from "./shared/secret-request";
import { SecretRequestCard } from "./client/secret-request-card";
import { transformRequestSecretToolCall } from "./client/transform-tool-call";

export default function contribute(client: PluginClientContext) {
  const stopTransformer = client.addTimelineTransformer({
    id: "hide-request-secret-tool-call",
    query: { itemType: "tool_call" },
    transform: transformRequestSecretToolCall,
  });

  const stopRenderer = client.addTimelineRenderer({
    kind: SECRET_REQUEST_TIMELINE_KIND,
    version: SECRET_REQUEST_TIMELINE_VERSION,
    schema: secretRequestTimelineDataSchema,
    Component: SecretRequestCard,
  });

  const stopSlashCommand = client.addSlashCommand({
    name: "secret",
    description: "Enter a secret privately without pasting it into chat",
    argumentHint: "[label]",
    context: "agent",
    async onSubmit({ agent, args, rpc }) {
      const label = args.trim();
      await rpc(createManualSecretRequestRpc, {
        agentId: agent.id,
        ...(label.length > 0 ? { label } : {}),
      });
    },
  });

  const stopCommandCenter = client.addCommandCenterItem({
    id: "provide-secret",
    title: "Provide secret privately",
    icon: "Lock",
    keywords: ["secret", "private", "password", "token", "key", "credential"],
    context: "agent",
    async onSelect({ agent, rpc }) {
      await rpc(createManualSecretRequestRpc, {
        agentId: agent.id,
      });
    },
  });

  return () => {
    stopTransformer();
    stopRenderer();
    stopSlashCommand();
    stopCommandCenter();
  };
}
