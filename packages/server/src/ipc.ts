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
  type LogQuery,
  type ModelCatalog,
  type ModelProviderSettings,
  TaskAttachmentUploadSchema,
  TaskCreateRequestSchema,
  toModelProviderSettings,
} from "@attackgraph/shared";
import type { AppLogger } from "./app-logger.js";
import type { ConfigStore } from "./config-store.js";
import type { EventHub } from "./event-hub.js";
import type { TaskEvent, TaskService } from "./task-service.js";

/**
 * IPC 传输层：渲染进程与主进程之间的请求分发，不经过网络。
 *
 * 桌面主进程通过 `ipcMain.handle` 调用 `invoke`，把结果直接送到渲染进程；
 * 事件推送走 `watch`，由主进程转发成 `webContents.send`。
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
  /** Application log store; defaults to the service's logger. */
  logger?: AppLogger;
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

/** 只把事件信封发给订阅了该任务的接收方。 */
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

  emit(taskId: string, event: TaskEvent): void {
    const set = this.listeners.get(taskId);
    if (set === undefined || set.size === 0) return;
    const envelope: AttackgraphEventEnvelope = {
      taskId,
      event: event.event as AttackgraphEventName,
      payload: event.payload as AttackgraphEventMap[AttackgraphEventName],
    };
    for (const sink of [...set]) sink(envelope);
  }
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
  const logger = options.logger ?? service.logger;
  const fanout = new EventFanout();
  // Read the config store per request so a key saved in the config page is
  // reflected without restarting the app.
  const catalog: () => Promise<ModelCatalog> =
    options.modelCatalog ??
    (async () => {
      const live = await options.configStore?.providerSettings();
      const config = live === undefined ? options.modelConfig : toModelProviderSettings(live.model);
      return discoverModels(config === undefined ? {} : { config });
    });

  // 服务端把结构化事件投进 EventHub；这里订阅同名频道，转发给 IPC 订阅者。
  const hub: EventHub<TaskEvent> = service.hub;
  const tapTask = (taskId: string): (() => void) =>
    hub.subscribe(taskId, {
      write: (event) => {
        fanout.emit(taskId, event);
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
        // 兼容只传 TaskSpec 的旧调用：默认创建即启动。
        const isWrapped = typeof rawInput === "object" && rawInput !== null && "spec" in rawInput;
        const parsed = isWrapped
          ? TaskCreateRequestSchema.safeParse(rawInput)
          : TaskCreateRequestSchema.safeParse({ spec: rawInput, start: true });
        if (!parsed.success) {
          throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error));
        }
        const created = await service.createTask(parsed.data.spec);
        // 创建即启动：与 HTTP 语义保持一致；显式 start:false 时留给 tasks:start。
        return parsed.data.start === false ? created : service.startTask(created.id);
      }

      case "attackgraph:tasks:start":
        return service.startTask(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:tasks:attach": {
        const input = asObject(rawInput);
        const taskId = requireString(input, "taskId");
        const files = input.files;
        if (!Array.isArray(files)) {
          throw new AttackgraphError("VALIDATION_ERROR", "files 必须是数组");
        }
        const parsed = TaskAttachmentUploadSchema.safeParse({ taskId, files });
        if (!parsed.success) {
          throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error));
        }
        return { taskId, attachments: await service.attachFiles(parsed.data) };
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

      case "attackgraph:tasks:archive":
        return service.archiveTask(requireString(asObject(rawInput), "taskId"));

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
        const revision = input.revision;
        return service.svg(
          requireString(input, "taskId"),
          requireString(input, "chain"),
          typeof revision === "number" ? revision : undefined,
        );
      }

      case "attackgraph:chains:set-position": {
        const input = asObject(rawInput);
        const position = input.position;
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

      case "attackgraph:task:messages": {
        const input = asObject(rawInput);
        const agent = input.agent;
        const taskId = requireString(input, "taskId");
        return {
          taskId,
          messages: await service.messages(taskId, typeof agent === "string" ? agent : undefined),
        };
      }

      case "attackgraph:task:post-message": {
        const input = asObject(rawInput);
        return service.postMessage(requireString(input, "taskId"), input.message as never);
      }

      case "attackgraph:task:artifacts":
        return service.artifacts(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:task:reports":
        return service.reports(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:sandbox-shell:target":
        return service.sandboxShellTarget(requireString(asObject(rawInput), "taskId"));

      case "attackgraph:vulns:list": {
        const query = (rawInput ?? {}) as VulnQuery;
        return service.listVulnerabilities(query);
      }

      case "attackgraph:vulns:get":
        return service.getVulnerability(requireString(asObject(rawInput), "uid"));

      case "attackgraph:vulns:stats":
        return service.vulnerabilityStats();

      case "attackgraph:logs:list": {
        const query = (rawInput ?? {}) as LogQuery;
        return logger.list(query);
      }

      case "attackgraph:logs:append": {
        const stored = logger.ingest(rawInput, "ui");
        return { accepted: stored !== undefined };
      }

      case "attackgraph:logs:clear":
        logger.clear();
        return { cleared: true };

      case "attackgraph:logs:file":
        return { path: logger.filePath };

      default:
        throw new AttackgraphError("NOT_FOUND", "未知的 IPC 通道", { channel });
    }
  };

  return {
    invoke,
    fanout,
    watch: async (taskId, sink) => {
      // 任务不存在时立刻报错，不建立订阅。
      service.getTask(taskId);
      const offFanout = fanout.subscribe(taskId, sink);
      const offHub = tapTask(taskId);
      // 首帧：把当前状态直接推给新订阅者，省去一次额外请求。
      const initial = service.taskStatusFrame(taskId);
      fanout.emit(taskId, initial);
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
