import {
  DEFAULT_BUDGET,
  DEFAULT_CONCURRENCY,
  type TaskConfigFile,
  type TaskRecord,
} from "@attackgraph/shared";
import { type FormEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { IndexedVulnerability, VulnListResult, VulnStats } from "../api/client.js";
import { PocDocumentModal } from "../components/PocDocumentModal.js";
import { SEVERITY_LABELS, SEVERITY_ORDER } from "../components/ReportPanel.js";
import { TaskConsole, type TaskConsoleApi } from "./TaskConsole.js";

/** Home workspace: task creation, cross-task vulnerabilities, tasks. */

export interface HomePageApi extends TaskConsoleApi {
  createTask(config: TaskConfigFile): Promise<TaskRecord>;
  listVulnerabilities(query?: {
    q?: string;
    severity?: string;
    runDir?: string;
    limit?: number;
    offset?: number;
  }): Promise<VulnListResult>;
  vulnerabilityStats(): Promise<VulnStats>;
}

type HomeView = "tasks" | "vulnerabilities";

const VULN_PAGE_SIZE = 10;

const EMPTY_VULN_STATS: VulnStats = {
  total: 0,
  bySeverity: {},
  tasks: [],
};

const HOME_VIEW_LABELS: Readonly<Record<HomeView, string>> = Object.freeze({
  tasks: "任务管理",
  vulnerabilities: "漏洞管理",
});

const HOME_VIEW_ORDER: readonly HomeView[] = ["tasks", "vulnerabilities"];

export interface TaskOpenOptions {
  view?: "canvases" | "reports";
  vulnerabilityId?: string;
}

export interface HomePageProps {
  client: HomePageApi;
  onSelectTask: (task: TaskRecord, options?: TaskOpenOptions) => void;
  taskPollIntervalMs?: number;
  /** Which workbench view to open first; the top bar drives this. */
  initialView?: HomeView;
  /** Hide the legacy in-page tabs when navigation lives in the top bar. */
  showViewTabs?: boolean;
}

interface TaskFormState {
  name: string;
  targets: string;
  mode: "single" | "multi";
  model: string;
  description: string;
  maxUsd: string;
  maxTurns: string;
  maxAgents: string;
  maxSandboxes: string;
}

const EMPTY_TASK_FORM: TaskFormState = {
  name: "",
  targets: "",
  mode: "single",
  model: "",
  description: "",
  maxUsd: String(DEFAULT_BUDGET.max_usd),
  maxTurns: String(DEFAULT_BUDGET.max_turns),
  maxAgents: String(DEFAULT_CONCURRENCY.max_agents),
  maxSandboxes: String(DEFAULT_CONCURRENCY.max_sandboxes),
};

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveNumber(value: string, label: string, integer = false): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label}必须大于 0`);
  }
  if (integer && !Number.isInteger(parsed)) {
    throw new Error(`${label}必须是整数`);
  }
  return parsed;
}

function parseTargets(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((target) => target.trim())
    .filter((target) => target.length > 0);
}

/** Build a task config from the form; budget/concurrency are always explicit. */
export function buildTaskConfig(form: TaskFormState): TaskConfigFile {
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
      mode: form.mode,
      model,
      ...(description === "" ? {} : { description }),
      budget: {
        max_usd: positiveNumber(form.maxUsd, "预算上限"),
        max_turns: positiveNumber(form.maxTurns, "最大轮次", true),
      },
      concurrency: {
        max_agents: positiveNumber(form.maxAgents, "最多 Agent", true),
        max_sandboxes: positiveNumber(form.maxSandboxes, "最多沙箱", true),
      },
    },
  };
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

export function HomePage({
  client,
  onSelectTask,
  taskPollIntervalMs = 10_000,
  initialView = "tasks",
  showViewTabs = true,
}: HomePageProps) {
  const [form, setForm] = useState<TaskFormState>(EMPTY_TASK_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
  const [severityFilter, setSeverityFilter] = useState("all");
  const [taskFilter, setTaskFilter] = useState("all");
  const [vulnQueryInput, setVulnQueryInput] = useState("");
  const [vulnQuery, setVulnQuery] = useState("");
  const [vulnPage, setVulnPage] = useState(0);
  const [vulnerabilities, setVulnerabilities] = useState<IndexedVulnerability[]>([]);
  const [vulnTotal, setVulnTotal] = useState(0);
  const [vulnStats, setVulnStats] = useState<VulnStats>(EMPTY_VULN_STATS);
  const [vulnLoading, setVulnLoading] = useState(false);
  const [vulnError, setVulnError] = useState<string | null>(null);
  const [view, setView] = useState<HomeView>(initialView);
  const [createOpen, setCreateOpen] = useState(false);
  const [pocEntry, setPocEntry] = useState<IndexedVulnerability | null>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const pocTriggerRef = useRef<HTMLButtonElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!createOpen) return;
    nameInputRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setCreateOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createOpen]);

  const closeCreate = (): void => {
    setCreateOpen(false);
    setFormError(null);
    createTriggerRef.current?.focus();
  };

  const submitTask = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setFormError(null);
    setFormNotice(null);
    let configFile: TaskConfigFile;
    try {
      configFile = buildTaskConfig(form);
    } catch (reason) {
      setFormError(messageOf(reason));
      return;
    }
    setCreating(true);
    try {
      const created = await client.createTask(configFile);
      setForm((current) => ({ ...current, name: "", targets: "", description: "" }));
      setFormNotice(`任务「${created.name}」已创建，可在下方任务列表启动。`);
      setTasksRefreshKey((value) => value + 1);
      setCreateOpen(false);
    } catch (reason) {
      setFormError(messageOf(reason));
    } finally {
      setCreating(false);
    }
  };

  const taskFingerprint = useMemo(
    () => tasks.map((task) => `${task.id}:${task.status}`).join("|"),
    [tasks],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: taskFingerprint intentionally refreshes the board when tasks change
  useEffect(() => {
    let active = true;
    setVulnLoading(true);
    void Promise.all([
      client.listVulnerabilities({
        ...(severityFilter === "all" ? {} : { severity: severityFilter }),
        ...(taskFilter === "all" ? {} : { runDir: taskFilter }),
        ...(vulnQuery === "" ? {} : { q: vulnQuery }),
        limit: VULN_PAGE_SIZE,
        offset: vulnPage * VULN_PAGE_SIZE,
      }),
      client.vulnerabilityStats(),
    ])
      .then(([list, stats]) => {
        if (!active) return;
        setVulnerabilities(list.items);
        setVulnTotal(list.total);
        setVulnStats(stats);
        setVulnError(null);
        setVulnLoading(false);
        const pageCount = Math.max(1, Math.ceil(list.total / VULN_PAGE_SIZE));
        if (vulnPage > pageCount - 1) setVulnPage(pageCount - 1);
      })
      .catch((reason) => {
        if (!active) return;
        setVulnError(`漏洞数据加载失败：${messageOf(reason)}`);
        setVulnLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, severityFilter, taskFilter, vulnQuery, taskFingerprint, vulnPage]);

  const vulnPageCount = Math.max(1, Math.ceil(vulnTotal / VULN_PAGE_SIZE));
  const severityCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const [severity, count] of Object.entries(vulnStats.bySeverity)) {
      counts.set(severity, count);
    }
    return counts;
  }, [vulnStats]);

  const localTaskFor = (entry: IndexedVulnerability): TaskRecord | undefined =>
    tasks.find((task) => task.runDir === entry.runDir);

  const closePoc = (): void => {
    setPocEntry(null);
    pocTriggerRef.current?.focus();
  };

  const selectView = (next: HomeView): void => {
    setView(next);
    setCreateOpen(false);
  };

  const handleViewKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + HOME_VIEW_ORDER.length) % HOME_VIEW_ORDER.length;
    const next = HOME_VIEW_ORDER[nextIndex];
    if (next === undefined) return;
    selectView(next);
    const tabs =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  };

  return (
    <section className="home-page" aria-label="工作台">
      {showViewTabs && (
        <div className="home-subnav" role="tablist" aria-label="工作台视图">
          {HOME_VIEW_ORDER.map((item, index) => (
            <button
              type="button"
              role="tab"
              id={`home-tab-${item}`}
              aria-selected={view === item}
              aria-controls={`home-panel-${item}`}
              tabIndex={view === item ? 0 : -1}
              className="home-subnav-tab"
              key={item}
              onClick={() => selectView(item)}
              onKeyDown={(event) => handleViewKeyDown(event, index)}
            >
              {HOME_VIEW_LABELS[item]}
            </button>
          ))}
        </div>
      )}

      <div
        className="home-view"
        id="home-panel-tasks"
        role="tabpanel"
        aria-labelledby="home-tab-tasks"
        hidden={view !== "tasks"}
      >
        <div className="home-toolbar">
          {formNotice !== null && (
            <p className="home-note" role="status">
              {formNotice}
            </p>
          )}
          <button
            type="button"
            ref={createTriggerRef}
            className="button button-primary"
            onClick={() => setCreateOpen(true)}
          >
            新建任务
          </button>
        </div>

        <TaskConsole
          client={client}
          onSelectTask={(task) => onSelectTask(task)}
          onTasksChange={setTasks}
          refreshKey={tasksRefreshKey}
          {...(taskPollIntervalMs === 10_000 ? {} : { pollIntervalMs: taskPollIntervalMs })}
        />
      </div>

      {createOpen && (
        <div className="modal-backdrop">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-task-title"
          >
            <header className="modal-header">
              <div>
                <h3 id="create-task-title">新建任务</h3>
                <p className="section-hint">任务创建后为等待状态，可在任务列表启动。</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭新建任务弹窗"
                onClick={closeCreate}
              >
                ×
              </button>
            </header>

            {formError !== null && (
              <div className="alert alert-error" role="alert">
                {formError}
              </div>
            )}

            <form className="create-task-form" onSubmit={(event) => void submitTask(event)}>
              <div className="modal-body">
                <div className="form-grid">
                  <label className="field">
                    <span>任务名称</span>
                    <input
                      ref={nameInputRef}
                      name="task-name"
                      value={form.name}
                      required
                      autoComplete="off"
                      onChange={(event) => setForm({ ...form, name: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>模式</span>
                    <select
                      name="task-mode"
                      value={form.mode}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          mode: event.target.value === "multi" ? "multi" : "single",
                        })
                      }
                    >
                      <option value="single">单 Agent</option>
                      <option value="multi">多 Agent</option>
                    </select>
                  </label>
                  <label className="field field-wide">
                    <span>目标</span>
                    <textarea
                      name="task-targets"
                      rows={3}
                      value={form.targets}
                      required
                      placeholder="每行一个目标，也可用逗号分隔"
                      spellCheck={false}
                      onChange={(event) => setForm({ ...form, targets: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>模型</span>
                    <input
                      name="task-model"
                      value={form.model}
                      required
                      autoComplete="off"
                      placeholder="provider/model"
                      spellCheck={false}
                      onChange={(event) => setForm({ ...form, model: event.target.value })}
                    />
                  </label>
                  <label className="field field-wide">
                    <span>任务说明（可选）</span>
                    <textarea
                      name="task-description"
                      rows={3}
                      value={form.description}
                      placeholder="凭据、范围、提示等上下文，会提供给 Agent"
                      onChange={(event) => setForm({ ...form, description: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>预算 USD</span>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={form.maxUsd}
                      onChange={(event) => setForm({ ...form, maxUsd: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>最大轮次</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={form.maxTurns}
                      onChange={(event) => setForm({ ...form, maxTurns: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>最多 Agent</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={form.maxAgents}
                      onChange={(event) => setForm({ ...form, maxAgents: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>最多沙箱</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={form.maxSandboxes}
                      onChange={(event) => setForm({ ...form, maxSandboxes: event.target.value })}
                    />
                  </label>
                </div>
              </div>
              <footer className="modal-footer">
                <button type="button" className="button" onClick={closeCreate}>
                  取消
                </button>
                <button type="submit" className="button button-primary" disabled={creating}>
                  {creating ? "创建中…" : "创建任务"}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {pocEntry !== null && (
        <PocDocumentModal
          taskName={pocEntry.taskName}
          vulnerability={pocEntry.vulnerability}
          onClose={closePoc}
        />
      )}

      <div
        className="home-view"
        id="home-panel-vulnerabilities"
        role="tabpanel"
        aria-labelledby="home-tab-vulnerabilities"
        hidden={view !== "vulnerabilities"}
      >
        <section className="home-card vuln-board" aria-labelledby="vuln-board-title">
          <header className="home-card-header">
            <div>
              <h3 id="vuln-board-title">漏洞管理</h3>
              <p className="section-hint">
                汇总所有工作目录中已索引的漏洞；点击漏洞标题打开 PoC 文档。
              </p>
            </div>
            <div className="heading-meta">
              <form
                className="canvas-control"
                onSubmit={(event) => {
                  event.preventDefault();
                  setVulnQuery(vulnQueryInput.trim());
                  setVulnPage(0);
                }}
              >
                <span>搜索</span>
                <input
                  name="vuln-query"
                  value={vulnQueryInput}
                  placeholder="标题 / 目标 / CVE"
                  onChange={(event) => setVulnQueryInput(event.target.value)}
                />
                <button type="submit" className="button button-small">
                  搜索
                </button>
              </form>
              <label className="canvas-control">
                <span>严重度</span>
                <select
                  name="vuln-severity-filter"
                  value={severityFilter}
                  onChange={(event) => {
                    setSeverityFilter(event.target.value);
                    setVulnPage(0);
                  }}
                >
                  <option value="all">全部（{vulnStats.total}）</option>
                  {SEVERITY_ORDER.map((severity) => (
                    <option value={severity} key={severity}>
                      {SEVERITY_LABELS[severity]}（{severityCounts.get(severity) ?? 0}）
                    </option>
                  ))}
                </select>
              </label>
              <label className="canvas-control">
                <span>任务</span>
                <select
                  name="vuln-task-filter"
                  value={taskFilter}
                  onChange={(event) => {
                    setTaskFilter(event.target.value);
                    setVulnPage(0);
                  }}
                >
                  <option value="all">全部任务</option>
                  {vulnStats.tasks.map((task) => (
                    <option value={task.runDir} key={task.runDir}>
                      {task.taskName}（{task.vulnerabilityCount}）
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </header>

          {vulnError !== null && (
            <div className="alert alert-error" role="alert">
              {vulnError}
            </div>
          )}

          {vulnLoading && vulnerabilities.length === 0 ? (
            <p className="empty-hint" role="status">
              正在查询漏洞库…
            </p>
          ) : vulnStats.total === 0 ? (
            <p className="empty-hint">尚无漏洞记录。</p>
          ) : vulnTotal === 0 ? (
            <p className="empty-hint">没有匹配当前筛选的漏洞。</p>
          ) : (
            <div className="table-scroll">
              <table className="vuln-table">
                <caption className="visually-hidden">跨任务漏洞列表</caption>
                <thead>
                  <tr>
                    <th scope="col">严重度</th>
                    <th scope="col">漏洞</th>
                    <th scope="col">任务</th>
                    <th scope="col">目标</th>
                    <th scope="col">CVSS / CVE</th>
                    <th scope="col">记录时间</th>
                  </tr>
                </thead>
                <tbody>
                  {vulnerabilities.map((entry) => {
                    const vulnerability = entry.vulnerability;
                    const localTask = localTaskFor(entry);
                    return (
                      <tr key={entry.uid}>
                        <td>
                          <span className={`severity-badge severity-${vulnerability.severity}`}>
                            {SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="link-button"
                            title={`打开漏洞 ${vulnerability.id} 的 PoC 文档`}
                            aria-haspopup="dialog"
                            onClick={(event) => {
                              pocTriggerRef.current = event.currentTarget;
                              setPocEntry(entry);
                            }}
                          >
                            {vulnerability.title}
                          </button>
                        </td>
                        <td>
                          {localTask === undefined ? (
                            <span title="该任务不在当前工作目录，仅展示已索引的漏洞">
                              {entry.taskName}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="link-button"
                              title={`打开任务 ${entry.taskName}`}
                              onClick={() => onSelectTask(localTask, { view: "reports" })}
                            >
                              {entry.taskName}
                            </button>
                          )}
                          <span className="task-id mono" title={entry.taskId} translate="no">
                            {entry.taskId}
                          </span>
                        </td>
                        <td className="targets" title={vulnerability.target}>
                          {vulnerability.target}
                        </td>
                        <td className="mono" translate="no">
                          {vulnerability.cvss_score === undefined
                            ? "—"
                            : `CVSS ${vulnerability.cvss_score}`}
                          {vulnerability.cve === undefined ? "" : ` · ${vulnerability.cve}`}
                        </td>
                        <td>
                          <time className="task-time" dateTime={vulnerability.created_at}>
                            {formatTime(vulnerability.created_at)}
                          </time>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {vulnTotal > 0 && (
            <nav className="vuln-pager" aria-label="漏洞分页">
              <p className="home-note" role="status">
                第 {vulnPage + 1} / {vulnPageCount} 页 · 本页 {vulnerabilities.length} 条 · 共{" "}
                {vulnTotal} 条
              </p>
              <div className="vuln-pager-controls">
                <button
                  type="button"
                  className="button button-small"
                  disabled={vulnPage === 0}
                  onClick={() => setVulnPage(vulnPage - 1)}
                >
                  上一页
                </button>
                <button
                  type="button"
                  className="button button-small"
                  disabled={vulnPage >= vulnPageCount - 1}
                  onClick={() => setVulnPage(vulnPage + 1)}
                >
                  下一页
                </button>
              </div>
            </nav>
          )}
        </section>
      </div>
    </section>
  );
}
