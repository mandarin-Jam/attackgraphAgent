import type { StagedAttachment, TaskRecord, TaskSpec } from "@attackgraph/shared";
import { type DragEvent, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { PickedFile } from "../api/client.js";
import { errorText, logError, logInfo } from "../logs/log-store.js";

/**
 * 「文件 → 新建任务」的任务创建弹窗。
 *
 * 取代原先复用整张 web 工作台首页（任务列表 + 漏洞看板）的做法：
 * 新建只需要填四个字段，创建成功后直接回调，由外壳打开任务页。
 */

export interface CreateTaskApi {
  createTask(spec: TaskSpec, options?: { start?: boolean }): Promise<TaskRecord>;
  /** 启动以 `start:false` 创建的任务。 */
  startTask?(taskId: string): Promise<TaskRecord>;
  /** 可用模型列表；缺失时退化为自由输入。 */
  listModels?(): Promise<{ models: { value: string }[]; errors: unknown[] }>;
  /** 打开系统文件选择器；缺失时隐藏附件入口（浏览器预览）。 */
  pickAttachments?(): Promise<PickedFile[]>;
  /** 把拖入的 `File` 换成宿主路径；缺失时禁用到拖入。 */
  filePath?(file: File): string;
  /** 任务创建后把附件复制到 workspace/attachments/。 */
  attachFiles?(taskId: string, paths: string[]): Promise<{ attachments: StagedAttachment[] }>;
}

export interface CreateTaskDialogProps {
  api: CreateTaskApi;
  /** 创建并启动成功后回调，任务已处于 running。 */
  onCreated: (task: TaskRecord) => void;
  onClose: () => void;
}

interface FormState {
  name: string;
  targets: string;
  model: string;
  description: string;
}

const EMPTY_FORM: FormState = { name: "", targets: "", model: "", description: "" };
const EMPTY_FILES: PickedFile[] = [];

/** 与主进程一致的上限，提前给出可读提示，避免创建后才失败。 */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function parseTargets(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((target) => target.trim())
    .filter((target) => target.length > 0);
}

/** 表单 → 任务规格；校验失败时抛出可直接展示的中文错误。 */
export function buildTaskSpec(form: FormState): TaskSpec {
  const name = form.name.trim();
  if (name === "") throw new Error("任务名称不能为空");
  const targets = parseTargets(form.targets);
  if (targets.length === 0) throw new Error("至少需要一个目标");
  const model = form.model.trim();
  if (model === "") throw new Error("模型不能为空");
  const description = form.description.trim();

  return {
    name,
    targets,
    model,
    ...(description === "" ? {} : { description }),
  };
}

export function CreateTaskDialog({ api, onCreated, onClose }: CreateTaskDialogProps) {
  const [form, setForm] = useState<FormState>({ ...EMPTY_FORM });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [files, setFiles] = useState<PickedFile[]>(EMPTY_FILES);
  const [dragging, setDragging] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef(true);
  const canPickAttachments = api.pickAttachments !== undefined;
  const canAttachFiles = api.attachFiles !== undefined;
  const canDrop = canPickAttachments && api.filePath !== undefined;

  const oversized = useMemo(
    () => files.filter((file) => file.bytes > MAX_ATTACHMENT_BYTES),
    [files],
  );

  useEffect(() => {
    nameRef.current?.focus();
    return () => {
      activeRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (api.listModels === undefined) return;
    void api
      .listModels()
      .then((catalog) => {
        if (!activeRef.current) return;
        const values = catalog.models.map((model) => model.value);
        setModels(values);
      })
      .catch(() => {
        // 模型列表拿不到不影响手动填写。
      });
  }, [api]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  const addFiles = (incoming: readonly PickedFile[]): void => {
    if (incoming.length === 0) return;
    // 同一路径只保留一份，重复选择或拖入不会叠成两条。
    setFiles((current) => {
      const seen = new Set(current.map((file) => file.path));
      const merged = [...current, ...incoming.filter((file) => !seen.has(file.path))];
      return merged.length === current.length ? current : merged;
    });
  };

  const pick = (): void => {
    void api
      .pickAttachments?.()
      .then((picked) => {
        if (activeRef.current) addFiles(picked);
      })
      .catch((reason: unknown) => {
        if (activeRef.current) setError(errorText(reason));
      });
  };

  const drop = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault();
    setDragging(false);
    const resolve = api.filePath;
    if (resolve === undefined || submitting) return;
    const picked: PickedFile[] = [];
    for (const file of Array.from(event.dataTransfer.files)) {
      const path = resolve(file);
      if (path === "") continue;
      picked.push({ name: file.name, path, bytes: file.size });
    }
    addFiles(picked);
  };

  const removeFile = (path: string): void => {
    setFiles((current) => current.filter((file) => file.path !== path));
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setError(null);
    let spec: TaskSpec;
    try {
      spec = buildTaskSpec(form);
    } catch (reason) {
      setError(messageOf(reason));
      return;
    }
    if (oversized.length > 0) {
      setError(`单个附件不能超过 25 MB：${oversized.map((file) => file.name).join("、")}`);
      return;
    }
    setSubmitting(true);
    const paths = files.map((file) => file.path);
    // 有附件且桌面端支持时延后启动：先落盘再启动，附件才会进入开场提示词。
    const deferred = paths.length > 0 && canAttachFiles;
    void api
      .createTask(spec, deferred ? { start: false } : {})
      .then(async (created) => {
        let task = created;
        if (paths.length > 0 && canAttachFiles) {
          // run 目录在创建后才有；附件失败不应丢掉已创建的任务。
          try {
            const result = await api.attachFiles?.(created.id, paths);
            logInfo("task.create", `已添加 ${result?.attachments.length ?? 0} 个附件`);
          } catch (reason) {
            logError("task.create", `附件添加失败：${errorText(reason)}`);
          }
        }
        if (deferred) {
          try {
            task = (await api.startTask?.(created.id)) ?? created;
          } catch (reason) {
            logError("task.create", `任务启动失败：${errorText(reason)}`);
          }
        }
        if (!activeRef.current) return;
        if (task.outcome === "error") {
          logError("task.create", task.errorSummary ?? "任务创建后启动失败");
        } else {
          logInfo("task.create", `已创建任务 ${task.name}`);
        }
        onCreated(task);
      })
      .catch((reason: unknown) => {
        logError("task.create", errorText(reason));
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setSubmitting(false);
      });
  };

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal create-task"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-task-title"
      >
        <header className="modal-header">
          <h2 id="create-task-title">新建任务</h2>
          <button
            type="button"
            className="button button-small"
            onClick={onClose}
            title="关闭"
            disabled={submitting}
          >
            ×
          </button>
        </header>

        <form className="create-task-body" onSubmit={submit}>
          <label className="config-field">
            <span>任务名称</span>
            <input
              ref={nameRef}
              type="text"
              value={form.name}
              placeholder="例如 ctf-2026"
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </label>

          <label className="config-field">
            <span>目标</span>
            <textarea
              value={form.targets}
              rows={3}
              placeholder="每行一个，例如 https://example.com"
              onChange={(event) => setForm({ ...form, targets: event.target.value })}
            />
          </label>

          <div className="config-field">
            <span>模型</span>
            {models.length > 0 ? (
              <select
                value={form.model}
                onChange={(event) => setForm({ ...form, model: event.target.value })}
              >
                <option value="">未选择</option>
                {models.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={form.model}
                placeholder="例如 deepseek/deepseek-flash"
                onChange={(event) => setForm({ ...form, model: event.target.value })}
              />
            )}
          </div>

          <label className="config-field">
            <span>描述（可选）</span>
            <textarea
              value={form.description}
              rows={2}
              placeholder="补充任务目标或约束"
              onChange={(event) => setForm({ ...form, description: event.target.value })}
            />
          </label>

          {canPickAttachments && (
            <div className="config-field">
              <span>附件（可选）</span>
              {files.length > 0 && (
                <ul className="create-task-files">
                  {files.map((file) => (
                    <li key={file.path}>
                      <span className="create-task-file-name" title={file.path}>
                        {file.name}
                      </span>
                      <span className={file.bytes > MAX_ATTACHMENT_BYTES ? "config-req" : "muted"}>
                        {formatBytes(file.bytes)}
                      </span>
                      <button
                        type="button"
                        className="button button-small"
                        onClick={() => removeFile(file.path)}
                        disabled={submitting}
                        aria-label={`移除 ${file.name}`}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                className={`create-task-drop${dragging ? " is-dragging" : ""}`}
                aria-label="添加附件"
                disabled={submitting}
                onClick={pick}
                onDragOver={(event) => {
                  if (!canDrop || submitting) return;
                  // 不阻止默认行为浏览器会拒绝投放，也不会触发 drop。
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "copy";
                  if (!dragging) setDragging(true);
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setDragging(false);
                }}
                onDrop={canDrop ? drop : undefined}
              >
                上传附件
              </button>
            </div>
          )}

          {error !== null && (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          )}

          <div className="create-task-actions">
            <button
              type="button"
              className="button button-small"
              onClick={onClose}
              disabled={submitting}
            >
              取消
            </button>
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "创建中…" : "创建并启动"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
