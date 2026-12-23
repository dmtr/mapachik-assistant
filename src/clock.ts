import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineTask,
  type Cursor,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

export async function clock(path: string, tick: () => void, interval = 15000) {
  const timer = defineTask<null, { phase: "tick" }, null>({
    name: "mapachik.clock",
    version: 1,
    initial: () => ({ phase: "tick" }),
    phases: {
      tick: async (_, runtime, context) => {
        try {
          tick();
        } catch (e) {
          console.error(e);
        }
        await runtime.sleepUntil(
          Date.now() + interval,
          { phase: "tick" },
          context,
        );
      },
    },
    abort: (_, runtime, context) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "aborted", result: null },
        }),
        context,
      ),
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "scheduler", tasks: [timer] }));
  const h = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: createModels(), registry },
    ctx,
  );
  const root = await h.root(ctx);
  await root.commit(async (tx) => {
    let hasLive = false;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks(
        {
          conversationId: root.id,
          kind: "mapachik.clock",
          order: "descending",
        },
        50,
        cursor,
      );
      if (
        page.items.some(
          (t) =>
            t.state.status !== "terminal" && t.state.status !== "completing",
        )
      ) {
        hasLive = true;
        break;
      }
      cursor = page.next;
    } while (cursor);
    if (!hasLive) {
      await tx.createTask(timer, null, {
        ownership: { kind: "conversation" },
        background: true,
      });
    }
  }, ctx);
  h.resume();
  return () => h.close(ctx);
}
