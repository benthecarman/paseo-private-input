import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  SECRET_REQUEST_TIMELINE_KIND,
  SECRET_REQUEST_TIMELINE_VERSION,
  answerSecretRequestRpc,
  createManualSecretRequestRpc,
  type SecretRequestTimelineData,
} from "./shared/secret-request";
import { SecretRequestManager } from "./server/secret-requests";
import { createSecretFileStore } from "./server/secret-store";
import { PRIVATE_INPUT_SYSTEM_PROMPT, createRequestSecretTool } from "./server/tool";

export default function contribute(server: PluginServerContext) {
  const store = createSecretFileStore();
  const stopSweep = store.startSweepScheduler();

  let latestPaseo: PluginHandlerContext["paseo"] | null = null;

  const manager = new SecretRequestManager(store, {
    async appendTimeline(agentId: string, id: string, data: SecretRequestTimelineData) {
      if (latestPaseo === null) {
        throw new Error("Daemon client is not ready");
      }
      await latestPaseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id,
        kind: SECRET_REQUEST_TIMELINE_KIND,
        version: SECRET_REQUEST_TIMELINE_VERSION,
        data,
      });
    },
    async sendAgentMessage(agentId: string, message: string) {
      if (latestPaseo === null) {
        throw new Error("Daemon client is not ready");
      }
      await latestPaseo.agents.ref(agentId).send(message, { activeTurnBehavior: "queue" });
    },
    async notify({ title, body, key, agentId }) {
      await server.notifications.send({
        title,
        body,
        key,
        open: { type: "agent", agentId },
      });
    },
  });

  const requestSecretTool = createRequestSecretTool(manager, (paseo) => {
    latestPaseo = paseo;
  });

  const stopOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    latestPaseo = paseo;
    if (request.background || request.purpose === "history") return;
    return {
      ...request,
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        PRIVATE_INPUT_SYSTEM_PROMPT,
      ],
      tools: [...request.tools, requestSecretTool],
    };
  });

  const stopCloseHook = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    latestPaseo = paseo;
    await manager.cancelForAgent(agent.id);
  });

  const stopArchiveHook = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    latestPaseo = paseo;
    await manager.cancelForAgent(agent.id);
  });

  server.handle(answerSecretRequestRpc, async (input, { paseo }) => {
    latestPaseo = paseo;
    return manager.answer(input);
  });

  server.handle(createManualSecretRequestRpc, async (input, { paseo }) => {
    latestPaseo = paseo;
    return manager.createManualRequest(input);
  });

  return async () => {
    stopSweep();
    stopOpenHook();
    stopCloseHook();
    stopArchiveHook();
    await manager.cancelAll();
  };
}
