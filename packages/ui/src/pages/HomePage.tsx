import type { Vulnerability } from "@attackgraph/reports";
import {
  type Budget,
  type Concurrency,
  DEFAULT_BUDGET,
  DEFAULT_CONCURRENCY,
  type GlobalConfig,
  type Profile,
  type Profiles,
  type TaskConfigFile,
  type TaskRecord,
} from "@attackgraph/shared";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TaskReports } from "../api/client.js";
import { SEVERITY_LABELS, SEVERITY_ORDER, severityRank } from "../components/ReportPanel.js";
import { TaskConsole, type TaskConsoleApi } from "./TaskConsole.js";

/** Home workspace: profiles, task creation, cross-task vulnerabilities, tasks. */

export interface HomePageApi extends TaskConsoleApi {
  createTask(config: TaskConfigFile): Promise<TaskRecord>;
  config(): Promise<GlobalConfig>;
  updateProfiles(profiles: Profiles): Promise<GlobalConfig>;
  reports(taskId: string): Promise<TaskReports>;
}

export interface TaskOpenOptions {
  view?: "canvases" | "reports";
  vulnerabilityId?: string;
}

export interface HomePageProps {
  client: HomePageApi;
  onSelectTask: (task: TaskRecord, options?: TaskOpenOptions) => void;
  taskPollIntervalMs?: number;
}

interface ProfileDraft {
  key: string;
  name: string;
  maxUsd: string;
  maxTurns: string;
  maxAgents: string;
  maxSandboxes: string;
}

interface TaskFormState {
  name: string;
  targets: string;
  mode: "single" | "multi";
  model: string;
  description: string;
  profile: string;
  maxUsd: string;
  maxTurns: string;
  maxAgents: string;
  maxSandboxes: string;
}

interface AggregatedVulnerability {
  task: TaskRecord;
  vulnerability: Vulnerability;
}

type BuildResult<T> = { ok: true; value: T } | { ok: false; error: string };

const EMPTY_TASK_FORM: TaskFormState = {
  name: "",
  targets: "",
  mode: "single",
  model: "",
  description: "",
  profile: "",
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

function draftFromProfile(name: string, profile: Profile, key: string): ProfileDraft {
  return {
    key,
    name,
    maxUsd: profile.budget === undefined ? "" : String(profile.budget.max_usd),
    maxTurns: profile.budget === undefined ? "" : String(profile.budget.max_turns),
    maxAgents: profile.concurrency === undefined ? "" : String(profile.concurrency.max_agents),
    maxSandboxes:
      profile.concurrency === undefined ? "" : String(profile.concurrency.max_sandboxes),
  };
}

export function draftsFromProfiles(profiles: Profiles): ProfileDraft[] {
  return Object.entries(profiles)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, profile], index) => draftFromProfile(name, profile, `profile-${index}`));
}

/** Convert editable rows into a validated profile map. */
export function buildProfiles(drafts: readonly ProfileDraft[]): BuildResult<Profiles> {
  const profiles: Profiles = {};
  try {
    for (const draft of drafts) {
      const name = draft.name.trim();
      if (name === "") throw new Error("Profile 名称不能为空");
      if (Object.hasOwn(profiles, name)) throw new Error(`Profile 名称重复：${name}`);

      const hasUsd = draft.maxUsd.trim() !== "";
      const hasTurns = draft.maxTurns.trim() !== "";
      if (hasUsd !== hasTurns) throw new Error(`Profile「${name}」的预算字段需同时填写`);
      const hasAgents = draft.maxAgents.trim() !== "";
      const hasSandboxes = draft.maxSandboxes.trim() !== "";
      if (hasAgents !== hasSandboxes) {
        throw new Error(`Profile「${name}」的并发字段需同时填写`);
      }

      const budget: Budget | undefined = hasUsd
        ? {
            max_usd: positiveNumber(draft.maxUsd, `Profile「${name}」预算上限`),
            max_turns: positiveNumber(draft.maxTurns, `Profile「${name}」最大轮次`, true),
          }
        : undefined;
      const concurrency: Concurrency | undefined = hasAgents
        ? {
            max_agents: positiveNumber(draft.maxAgents, `Profile「${name}」最多 Agent`, true),
            max_sandboxes: positiveNumber(draft.maxSandboxes, `Profile「${name}」最多沙箱`, true),
          }
        : undefined;

      profiles[name] = {
        ...(budget === undefined ? {} : { budget }),
        ...(concurrency === undefined ? {} : { concurrency }),
      };
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
  return { ok: true, value: profiles };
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
    ...(form.profile === "" ? {} : { profile: form.profile }),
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

export function HomePage({ client, onSelectTask, taskPollIntervalMs = 10_000 }: HomePageProps) {
  const [config, setConfig] = useState<GlobalConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ProfileDraft[]>([]);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [form, setForm] = useState<TaskFormState>(EMPTY_TASK_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
  const [severityFilter, setSeverityFilter] = useState("all");
  const [taskFilter, setTaskFilter] = useState("all");
  const [vulnerabilities, setVulnerabilities] = useState<AggregatedVulnerability[]>([]);
  const [vulnLoading, setVulnLoading] = useState(false);
  const [vulnError, setVulnError] = useState<string | null>(null);
  const [vulnReload, setVulnReload] = useState(0);
  const nextProfileKey = useRef(1);

  const loadConfig = useCallback(async () => {
    try {
      const next = await client.config();
      setConfig(next);
      setDrafts(draftsFromProfiles(next.profiles));
      setConfigError(null);
    } catch (reason) {
      setConfigError(messageOf(reason));
    }
  }, [client]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const saveProfiles = async (): Promise<void> => {
    const built = buildProfiles(drafts);
    if (!built.ok) {
      setProfileError(built.error);
      setProfileNotice(null);
      return;
    }
    setProfileSaving(true);
    setProfileError(null);
    setProfileNotice(null);
    try {
      const next = await client.updateProfiles(built.value);
      setConfig(next);
      setDrafts(draftsFromProfiles(next.profiles));
      setProfileNotice("Profile 已保存");
    } catch (reason) {
      setProfileError(messageOf(reason));
    } finally {
      setProfileSaving(false);
    }
  };

  const addProfile = (): void => {
    const key = `new-${nextProfileKey.current++}`;
    setDrafts((current) => [
      ...current,
      { key, name: "", maxUsd: "", maxTurns: "", maxAgents: "", maxSandboxes: "" },
    ]);
    setProfileNotice(null);
  };

  const updateDraft = (key: string, patch: Partial<ProfileDraft>): void => {
    setDrafts((current) =>
      current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)),
    );
    setProfileNotice(null);
  };

  const removeDraft = (key: string): void => {
    setDrafts((current) => current.filter((draft) => draft.key !== key));
    setProfileNotice(null);
  };

  const selectProfile = (name: string): void => {
    const profile = name === "" ? undefined : config?.profiles[name];
    setForm((current) => ({
      ...current,
      profile: name,
      maxUsd: profile?.budget === undefined ? current.maxUsd : String(profile.budget.max_usd),
      maxTurns: profile?.budget === undefined ? current.maxTurns : String(profile.budget.max_turns),
      maxAgents:
        profile?.concurrency === undefined
          ? current.maxAgents
          : String(profile.concurrency.max_agents),
      maxSandboxes:
        profile?.concurrency === undefined
          ? current.maxSandboxes
          : String(profile.concurrency.max_sandboxes),
    }));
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: taskFingerprint intentionally drives report refreshes
  useEffect(() => {
    if (tasks.length === 0) {
      setVulnerabilities([]);
      setVulnError(null);
      setVulnLoading(false);
      return;
    }
    let active = true;
    setVulnLoading(true);
    void Promise.all(
      tasks.map(async (task) => {
        try {
          const reports = await client.reports(task.id);
          return { ok: true as const, task, reports };
        } catch (reason) {
          return { ok: false as const, task, message: messageOf(reason) };
        }
      }),
    ).then((groups) => {
      if (!active) return;
      const entries = groups.flatMap((group) =>
        group.ok
          ? group.reports.vulnerabilities.map((vulnerability) => ({
              task: group.task,
              vulnerability,
            }))
          : [],
      );
      entries.sort((left, right) => {
        const bySeverity =
          severityRank(left.vulnerability.severity) - severityRank(right.vulnerability.severity);
        if (bySeverity !== 0) return bySeverity;
        return (right.vulnerability.cvss_score ?? 0) - (left.vulnerability.cvss_score ?? 0);
      });
      setVulnerabilities(entries);
      setVulnError(
        groups.length > 0 && groups.every((group) => !group.ok)
          ? `漏洞数据加载失败：${groups[0]?.ok === false ? groups[0].message : "未知错误"}`
          : null,
      );
      setVulnLoading(false);
    });
    return () => {
      active = false;
    };
  }, [client, taskFingerprint, vulnReload]);

  const visibleVulnerabilities = useMemo(
    () =>
      vulnerabilities.filter(({ task, vulnerability }) => {
        if (severityFilter !== "all" && vulnerability.severity !== severityFilter) return false;
        if (taskFilter !== "all" && task.id !== taskFilter) return false;
        return true;
      }),
    [severityFilter, taskFilter, vulnerabilities],
  );

  const severityCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { vulnerability } of vulnerabilities) {
      counts.set(vulnerability.severity, (counts.get(vulnerability.severity) ?? 0) + 1);
    }
    return counts;
  }, [vulnerabilities]);

  const profileNames = useMemo(
    () => Object.keys(config?.profiles ?? {}).sort((left, right) => left.localeCompare(right)),
    [config],
  );

  const openVulnerability = (task: TaskRecord, vulnerabilityId: string): void => {
    onSelectTask(task, { view: "reports", vulnerabilityId });
  };

  return (
    <section className="home-page" aria-label="工作台">
      <div className="home-grid">
        <section className="home-card profile-panel" aria-labelledby="profile-title">
          <header className="home-card-header">
            <div>
              <h3 id="profile-title">Profile 配置</h3>
              <p className="section-hint">预算与并发会作为新建任务的默认值。</p>
            </div>
            <button type="button" className="button button-small" onClick={addProfile}>
              新增 Profile
            </button>
          </header>

          {configError !== null && (
            <div className="alert alert-error" role="alert">
              {configError}
              <button
                type="button"
                className="button button-small"
                onClick={() => void loadConfig()}
              >
                重试
              </button>
            </div>
          )}
          {profileError !== null && (
            <div className="alert alert-error" role="alert">
              {profileError}
            </div>
          )}
          {profileNotice !== null && profileError === null && (
            <p className="home-note" role="status">
              {profileNotice}
            </p>
          )}

          {config === null && configError === null ? (
            <p className="empty-hint" role="status">
              正在加载全局配置…
            </p>
          ) : drafts.length === 0 ? (
            <p className="empty-hint">还没有 Profile；新增后可为不同任务预设预算与并发。</p>
          ) : (
            <div className="profile-list">
              {drafts.map((draft) => (
                <fieldset className="profile-row" key={draft.key}>
                  <legend className="visually-hidden">
                    {draft.name === "" ? "未命名 Profile" : `Profile ${draft.name}`}
                  </legend>
                  <label className="field field-name">
                    <span>名称</span>
                    <input
                      name={`profile-name-${draft.key}`}
                      value={draft.name}
                      placeholder="如 web-external"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => updateDraft(draft.key, { name: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>预算 USD</span>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={draft.maxUsd}
                      placeholder="默认"
                      onChange={(event) => updateDraft(draft.key, { maxUsd: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>最大轮次</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={draft.maxTurns}
                      placeholder="默认"
                      onChange={(event) => updateDraft(draft.key, { maxTurns: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>最多 Agent</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={draft.maxAgents}
                      placeholder="默认"
                      onChange={(event) =>
                        updateDraft(draft.key, { maxAgents: event.target.value })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>最多沙箱</span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={draft.maxSandboxes}
                      placeholder="默认"
                      onChange={(event) =>
                        updateDraft(draft.key, { maxSandboxes: event.target.value })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button button-small button-danger"
                    aria-label={`删除 Profile ${draft.name === "" ? "未命名" : draft.name}`}
                    onClick={() => removeDraft(draft.key)}
                  >
                    删除
                  </button>
                </fieldset>
              ))}
            </div>
          )}

          {config !== null && (
            <p className="home-note">
              全局上限：并发任务 {config.limits.max_concurrent_tasks} · Agent{" "}
              {config.limits.max_total_agents} · 沙箱 {config.limits.max_total_sandboxes}
            </p>
          )}
          <div className="home-actions">
            <button
              type="button"
              className="button"
              disabled={profileSaving || config === null}
              onClick={() => void saveProfiles()}
            >
              {profileSaving ? "保存中…" : "保存 Profile"}
            </button>
          </div>
        </section>

        <section className="home-card create-task-panel" aria-labelledby="create-task-title">
          <header className="home-card-header">
            <div>
              <h3 id="create-task-title">新建任务</h3>
              <p className="section-hint">任务创建后为等待状态，可在任务列表启动。</p>
            </div>
          </header>

          {formError !== null && (
            <div className="alert alert-error" role="alert">
              {formError}
            </div>
          )}
          {formNotice !== null && formError === null && (
            <p className="home-note" role="status">
              {formNotice}
            </p>
          )}

          <form className="create-task-form" onSubmit={(event) => void submitTask(event)}>
            <div className="form-grid">
              <label className="field">
                <span>任务名称</span>
                <input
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
                    setForm({ ...form, mode: event.target.value === "multi" ? "multi" : "single" })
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
              <label className="field">
                <span>Profile</span>
                <select
                  name="task-profile"
                  value={form.profile}
                  onChange={(event) => selectProfile(event.target.value)}
                >
                  <option value="">不使用 Profile</option>
                  {profileNames.map((name) => (
                    <option value={name} key={name}>
                      {name}
                    </option>
                  ))}
                </select>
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
            <div className="home-actions">
              <button type="submit" className="button button-primary" disabled={creating}>
                {creating ? "创建中…" : "创建任务"}
              </button>
            </div>
          </form>
        </section>
      </div>

      <section className="home-card vuln-board" aria-labelledby="vuln-board-title">
        <header className="home-card-header">
          <div>
            <h3 id="vuln-board-title">漏洞管理</h3>
            <p className="section-hint">汇总所有任务的漏洞；点击条目打开对应任务的报告详情。</p>
          </div>
          <div className="heading-meta">
            <label className="canvas-control">
              <span>严重度</span>
              <select
                name="vuln-severity-filter"
                value={severityFilter}
                onChange={(event) => setSeverityFilter(event.target.value)}
              >
                <option value="all">全部（{vulnerabilities.length}）</option>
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
                onChange={(event) => setTaskFilter(event.target.value)}
              >
                <option value="all">全部任务</option>
                {tasks.map((task) => (
                  <option value={task.id} key={task.id}>
                    {task.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button button-small"
              onClick={() => setVulnReload((value) => value + 1)}
            >
              刷新
            </button>
          </div>
        </header>

        {vulnError !== null && (
          <div className="alert alert-error" role="alert">
            {vulnError}
          </div>
        )}

        {vulnLoading && vulnerabilities.length === 0 ? (
          <p className="empty-hint" role="status">
            正在汇总漏洞…
          </p>
        ) : vulnerabilities.length === 0 ? (
          <p className="empty-hint">尚无漏洞记录。</p>
        ) : visibleVulnerabilities.length === 0 ? (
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
                {visibleVulnerabilities.map(({ task, vulnerability }) => (
                  <tr key={`${task.id}/${vulnerability.id}`}>
                    <td>
                      <span className={`severity-badge severity-${vulnerability.severity}`}>
                        {SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-button"
                        title={`在任务「${task.name}」中查看漏洞 ${vulnerability.id}`}
                        onClick={() => openVulnerability(task, vulnerability.id)}
                      >
                        {vulnerability.title}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-button"
                        title={`打开任务 ${task.name}`}
                        onClick={() => onSelectTask(task, { view: "reports" })}
                      >
                        {task.name}
                      </button>
                      <span className="task-id mono" title={task.id} translate="no">
                        {task.id}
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
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="home-note" role="status">
          显示 {visibleVulnerabilities.length} / {vulnerabilities.length} 条漏洞。
        </p>
      </section>

      <TaskConsole
        client={client}
        onSelectTask={(task) => onSelectTask(task)}
        onTasksChange={setTasks}
        refreshKey={tasksRefreshKey}
        {...(taskPollIntervalMs === 10_000 ? {} : { pollIntervalMs: taskPollIntervalMs })}
      />
    </section>
  );
}
