import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  AssistantEntry,
  MemoryStorage,
  createRegistry,
  Harness,
  type Conversation,
  type SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

function formatFailure(result: SettledSubmissionRecord) {
  if (result.status === "unanswered") {
    const detail =
      result.detail !== undefined ? ": " + JSON.stringify(result.detail) : "";
    return `Generation failed (${result.reason}${detail}).`;
  }
  return `Generation failed (unexpected status ${result.status}, type ${result.type}).`;
}

async function runTurn(
  session: Conversation,
  content: string,
  signal?: AbortSignal,
) {
  const submission = await session.submit({ type: "input", content }, ctx);
  const waitCtx = signal ? withAbortSignal(signal, ctx) : ctx;
  const result = await submission.wait(waitCtx);
  if (result.status !== "done" || result.type !== "input")
    throw Error(formatFailure(result));
  const entry = await session.commit(
    (tx) => tx.entry(AssistantEntry, result.answer),
    ctx,
  );
  return (
    entry?.model
      ?.flatMap((m) =>
        m.role === "assistant"
          ? m.content.map((p) => (p.type === "text" ? p.text : ""))
          : [],
      )
      .join("") || "No text response."
  );
}

export function isLocal(model: string) {
  return model.startsWith("llama:");
}

function modelSetup(id: string) {
  const models = createModels();
  if (!isLocal(id)) {
    models.setProvider(openaiProvider());
    return { models, model: { provider: "openai", modelId: id } };
  }
  const modelId = id.slice("llama:".length).trim();
  if (!modelId) throw Error("Missing llama.cpp model alias.");
  const provider = "llama";
  const baseUrl = "http://127.0.0.1:8080/v1";
  models.setProvider(
    createProvider({
      id: provider,
      baseUrl,
      api: openAICompletionsApi(),
      auth: {
        apiKey: {
          name: "Local llama.cpp",
          async resolve() {
            // The completions client requires a nonempty token even on loopback.
            return { auth: { apiKey: "llama" } };
          },
        },
      },
      models: [
        {
          id: modelId,
          name: modelId,
          provider,
          baseUrl,
          api: "openai-completions",
          reasoning: false,
          input: ["text"],
          contextWindow: 32768,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: {
            supportsStore: false,
            supportsDeveloperRole: false,
            maxTokensField: "max_tokens",
          },
        },
      ],
    }),
  );
  return { models, model: { provider, modelId } };
}

export async function openAgent(
  path: string,
  modelId: string,
  instructions: string,
  options: { resume?: boolean } = {},
) {
  const { models, model } = modelSetup(modelId);
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    { models, registry: createRegistry() },
    ctx,
  );
  const root = await harness.root(ctx);
  await root.configure({ model, instructions }, ctx);
  if (options.resume === false) {
    const live = await harness.inspect(ctx);
    for (const sub of live.submissions)
      await harness.abortSubmission(sub.id, ctx);
    for (const task of live.tasks) await harness.abortTask(task.record.id, ctx);
    if (live.submissions.length || live.tasks.length)
      await harness.waitForIdle(ctx);
  } else {
    harness.resume();
  }
  return {
    close: () => harness.close(ctx),
    async chat(content: string, isolated = false, signal?: AbortSignal) {
      const session = isolated
        ? await harness.createConversation(
            {
              ownership: { kind: "ownerless" },
              agent: { model, instructions },
            },
            ctx,
          )
        : root;
      try {
        return await runTurn(session, content, signal);
      } catch (error) {
        if (isolated && signal?.aborted)
          await session.abort(ctx).catch(() => {});
        throw error;
      }
    },
  };
}

export async function runPrompt(
  modelId: string,
  instructions: string,
  content: string,
  signal?: AbortSignal,
) {
  const { models, model } = modelSetup(modelId);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry: createRegistry() },
    ctx,
  );
  try {
    const root = await harness.root(ctx);
    await root.configure({ model, instructions }, ctx);
    try {
      return await runTurn(root, content, signal);
    } catch (error) {
      if (signal?.aborted) await root.abort(ctx).catch(() => {});
      throw error;
    }
  } finally {
    await harness.close(ctx).catch(() => {});
  }
}
