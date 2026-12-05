import type { TaskConfigFile, TaskRecord } from "@attackgraph/shared";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { errorText, logError, logInfo } from "../logs/log-store.js";

/**
 * 「文件 → 新建任务」的任务创建弹窗。
 *
 * 取代原先复用整张 web 工作台首页（任务列表 + 漏洞看板）的做法：
 * 新建只需要填四个字段，创建成功后直接回调，由外壳打开任务页。
 */

export interface CreateTaskApi {
  createTask(config: TaskConfigFile): Promise<TaskRecord>;
  /** 可用模型列表；缺失时退化为自由输入。 */
  listModels?(): Promise<{ models: { value: string }[]; errors: unknown[] }>;
}

export interface CreateTaskDialogProps {
  api: CreateTaskApi;
  /** 创建并启动成功后回调，任务已处于 running。 */
  onCreated: (task: TaskRecord) => void;
  onClose: () => void;
  /** 预填模型（通常是当前配置里的默认模型）。 */
  defaultModel?: string;
}

interface FormState {
  name: string;
  targets: string;
  model: string;
  description: string;
}

const EMPTY_FORM: FormState = { name: "", targets: "", model: "", description: "" };

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function parseTargets(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((target) => target.trim())
    .filter((target) => target.length > 0);
}

/** 表单 → 任务配置；校验失败时抛出可直接展示的中文错误。 */
export function buildTaskConfig(form: FormState): TaskConfigFile {
  const name = form.name.trim();
  if (name === "") throw new Error("任务名称不能为空");
  const targets = parseTargets(form.targets);
  if (targets.length === 0) throw new Error("至少需要一个目标");
  const model = form.model.trim();
  if (model === "") throw new Error("模型不能为空");
  const description = form.description.trim();

  return {
    version: 1,
    task: {
      name,
      targets,
      model,
      ...(description === "" ? {} : { description }),
    },
  };
}

export function CreateTaskDialog({ api, onCreated, onClose, defaultModel }: CreateTaskDialogProps) {
  const [form, setForm] = useState<FormState>({ ...EMPTY_FORM, model: defaultModel ?? "" });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef(true);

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
        // 只有一个可选模型时直接填上，省一次输入。
        setForm((current) =>
          current.model === "" && values.length === 1 && values[0] !== undefined
            ? { ...current, model: values[0] }
            : current,
        );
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

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setError(null);
    let config: TaskConfigFile;
    try {
      config = buildTaskConfig(form);
    } catch (reason) {
      setError(messageOf(reason));
      return;
    }
    setSubmitting(true);
    void api
      .createTask(config)
      .then((task) => {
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
