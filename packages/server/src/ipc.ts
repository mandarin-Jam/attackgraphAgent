import { discoverModels } from "@attackgraph/agent";
import type {
  AttackgraphEventEnvelope,
  AttackgraphEventMap,
  AttackgraphEventName,
  AttackgraphInvokeMap,
  VulnQuery,
} from "@attackgraph/ipc";
import {
  AttackgraphError,
  formatZodError,
  GlobalConfigUpdateSchema,
  isAttackgraphError,
  type ModelCatalog,
  type ModelProviderSettings,
  TaskConfigFileSchema,
} from "@attackgraph/shared";
import type { ConfigStore } from "./config-store.js";
import type { SseHub } from "./sse.js";
import type { TaskService, VulnScope } from "./task-service.js";

/**
 * IPC 传输层：与 http.ts 一一对应的请求分发，但不经过网络。
 *
 * 桌面主进程通过 `ipcMain.handle` 调用 `invoke`，把结果直接送到渲染进程；
 * 事件推送走 `onEvent`，由主进程转发成 `webContents.send`。
 */

export type IpcHandler = <C extends keyof AttackgraphInvokeMap>(
  channel: C,
  input: AttackgraphInvokeMap[C]["input"],
) => Promise<AttackgraphInvokeMap[C]["output"]>;

export type IpcEventSink = (envelope: AttackgraphEventEnvelope) => void;

export interface IpcBridgeOptions {
  service: TaskService;
  /** 配置读写；不传则 config 通道返回 NOT_FOUND。 */
  configStore?: ConfigStore;
  /** `model` block from `~/.config/attackgraph/config.yaml`. */
  modelConfig?: ModelProviderSettings;
  /** Model discovery override; defaults to the configured provider address. */
  modelCatalog?: () => Promise<ModelCatalog>;
  /** Extra channels owned by the host (desktop shell), e.g. shell/workspace. */
  extra?: Partial<Record<keyof AttackgraphInvokeMap, (input: never) => Promise<unknown>>>;
}

function parseVulnScope(value: unknown): VulnScope {
  if (value === undefined || value === null || value === "" || value === "all") return "all";
  if (value === "current") return "current";
  throw new AttackgraphError("VALIDATION_ERROR", "scope must be current or all", { value });
}

function asObject(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) {
    throw new AttackgraphError("VALIDATION_ERROR", "IPC 参数必须是对象");
  }
  return input as Record<string, unknown>;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value === "") {
    throw new AttackgraphError("VALIDATION_ERROR", `${key} 必须是非空字符串`, { key });
  }
  return value;
}

/** 只把事件信封发给订阅了该任务与事件的接收方。 */
class EventFanout {
  private readonly listeners = new Map<string, Set<IpcEventSink>>();

  subscribe(taskId: string, sink: IpcEventSink): () => void {
    const set = this.listeners.get(taskId) ?? new Set<IpcEventSink>();
    set.add(sink);
    this.listeners.set(taskId, set);
    return () => {
      set.delete(sink);
      if (set.size === 0) this.listeners.delete(taskId);
    };
  }

  readerCount(taskId: string): number {
    return this.listeners.get(taskId)?.size ?? 0;
  }

  emit(taskId: string, chunk: string): void {
    const set = this.listeners.get(taskId);
    if (set === undefined || set.size === 0) return;
    for (const envelope of parseFrames(taskId, chunk)) {
      for (const sink of [...set]) sink(envelope);
    }
  }
}

/**
 * SSE 帧 → 事件信封。服务端仍然按 SSE 格式产出，因为它同时服务浏览器模式；
 * 这里解析成结构化对象，渲染进程不必再处理文本协议。
 */
export function parseFrames(taskId: string, chunk: string): AttackgraphEventEnvelope[] {
  const out: AttackgraphEventEnvelope[] = [];
  for (const block of chunk.split("\n\n")) {
    if (block.trim() === "" || block.startsWith(":")) continue;
    let name: string | null = null;
    let data: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("event: ")) name = line.slice("event: ".length).trim();
      else if (line.startsWith("data: ")) data = line.slice("data: ".length).trim();
    }
    if (name === null || data === null) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (typeof payload !== "object" || payload === null) continue;
    if (name === "task.status" || name === "graph.revision" || name === "artifact.ready") {
      out.push({
        taskId,
        event: name as AttackgraphEventName,
        payload: payload as AttackgraphEventMap[AttackgraphEventName],
      });
    }
  }
  return out;
}

export interface IpcBridge {
  invoke: IpcHandler;
  /** 订阅某个任务的事件流；返回取消订阅函数。 */
  watch(taskId: string, sink: IpcEventSink): Promise<() => void>;
  /** 主进程内部使用：把服务端发布的分片推给订阅者。 */
  readonly fanout: EventFanout;
}

export function createIpcBridge(options: IpcBridgeOptions): IpcBridge {
  const { service } = options;
  const fanout = new EventFanout();
  const catalog: () => Promise<ModelCatalog> =
    options.modelCatalog ??
    (() =>
      discoverModels(options.modelConfig === undefined ? {} : { config: options.modelConfig }));

  // 服务端仍然往 hub 里写 SSE 文本；这里订阅同名频道，转成结构化事件。
  const hub: SseHub = service.hub;
  const tapTask = (taskId: string): (() => void) =>
    hub.subscribe(taskId, {
      write: (chunk) => {
        fanout.emit(taskId, chunk);
        return true;
      },
    });

  const invoke: IpcHandler = async (channel, rawInput) => {
    const extra = options.extra?.[channel];
    if (extra !== undefined) {
      return (await extra(rawInput as never)) as never;
    }

    switch (channel) {
      case "attackgraph:health":
        return { status: "ok" };

      case "attackgraph:models":
        return catalog();

      case "attackgraph:config:read": {
        const store = requireStore(options.configStore);
        return store.read();
      }

      case "attackgraph:config:update": {
        const store = requireStore(options.configStore);
        const parsed = GlobalConfigUpdateSchema.safeParse(rawInput);
        if (!parsed.success) {
          throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error));
        }
        return store.update(parsed.data);
      }

      case "attackgraph:tasks:list":
        return service.listTasks();

      case "attackgraph:tasks:get":
        return service.getTask(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:tasks:create": {
        const parsed = TaskConfigFileSchema.safeParse(rawInput);
        if (!parsed.success) {
          throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error));
        }
        const created = await service.createTask(parsed.data);
        // 创建即启动：与 HTTP 语义保持一致。
        return service.startTask(created.id);
      }

      case "attackgraph:tasks:delete":
        await service.deleteTask(requireString(asObject(rawInput), "taskId"));
        return undefined;

      case "attackgraph:tasks:pause":
        return service.pauseTask(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:tasks:resume":
        return service.resumeTask(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:tasks:cancel":
        return service.cancelTask(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:chains:list":
        return service.chains(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:chains:graph": {
        const input = asObject(rawInput);
        return service.graph(requireString(input, "taskId"), requireString(input, "chain"));
      }

      case "attackgraph:chains:layout": {
        const input = asObject(rawInput);
        return service.layout(requireString(input, "taskId"), requireString(input, "chain"));
      }

      case "attackgraph:chains:svg": {
        const input = asObject(rawInput);
        const revision = input["revision"];
        return service.svg(
          requireString(input, "taskId"),
          requireString(input, "chain"),
          typeof revision === "number" ? revision : undefined,
        );
      }

      case "attackgraph:chains:set-position": {
        const input = asObject(rawInput);
        const position = input["position"];
        if (
          typeof position !== "object" ||
          position === null ||
          typeof (position as { x?: unknown }).x !== "number" ||
          typeof (position as { y?: unknown }).y !== "number"
        ) {
          throw new AttackgraphError("VALIDATION_ERROR", "position 必须是 {x,y}");
        }
        return service.setUserNodePosition(
          requireString(input, "taskId"),
          requireString(input, "chain"),
          requireString(input, "nodeId"),
          position as { x: number; y: number },
        );
      }

      case "attackgraph:task:assets":
        return (await service.assets(requireString(asObject(rawInput), "taskId"))) as never;

      case "attackgraph:task:refresh-assets":
        return (await service.refreshAssets(requireString(asObject(rawInput), "taskId"))) as never;

      case "attackgraph:task:messages": {
        const input = asObject(rawInput);
        const agent = input["agent"];
        const taskId = requireString(input, "taskId");
        return {
          taskId,
          messages: await service.messages(taskId, typeof agent === "string" ? agent : undefined),
        };
      }

      case "attackgraph:task:post-message": {
        const input = asObject(rawInput);
        return service.postMessage(requireString(input, "taskId"), input["message"] as never);
      }

      case "attackgraph:task:artifacts":
        return service.artifacts(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:task:reports":
        return service.reports(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:vulns:list": {
        const query = (rawInput ?? {}) as VulnQuery;
        const scope = parseVulnScope(query.scope);
        return service.listVulnerabilities(query, scope);
      }

      case "attackgraph:vulns:stats": {
        const input = asObject(rawInput ?? {});
        return service.vulnerabilityStats(parseVulnScope(input["scope"] ?? "all"));
      }

      default:
        throw new AttackgraphError("NOT_FOUND", "未知的 IPC 通道", { channel });
    }
  };

  return {
    invoke,
    fanout,
    watch: async (taskId, sink) => {
      // 通道存在性检查：任务不存在时立刻报错，和 HTTP 的握手前校验一致。
      service.getTask(taskId);
      const offFanout = fanout.subscribe(taskId, sink);
      const offHub = tapTask(taskId);
      // 首帧：把当前状态直接推给新订阅者，替代 SSE 的连接首包。
      const initial = parseFrames(taskId, service.taskStatusFrame(taskId));
      for (const envelope of initial) sink(envelope);
      return () => {
        offFanout();
        offHub();
      };
    },
  };
}

function requireStore(store: ConfigStore | undefined): ConfigStore {
  if (store === undefined) {
    throw new AttackgraphError("NOT_FOUND", "config endpoint disabled");
  }
  return store;
}

/** 把异常转成可以跨 IPC 传输、且不丢字段的形状。 */
export function toInvokeFailure(error: unknown): {
  __attackgraphError: true;
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (isAttackgraphError(error)) {
    const payload = error.toJSON();
    return { __attackgraphError: true, code: payload.code, message: payload.message };
  }
  return {
    __attackgraphError: true,
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
  };
}
