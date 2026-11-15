import type { TaskRecord } from "@attackgraph/shared";
import { useEffect, useState } from "react";
import { StatusBadge } from "../components/StatusBadge.js";

/** New landing page: editorial hero plus a random three-task preview. */

export interface LandingPageApi {
  listTasks(): Promise<TaskRecord[]>;
}

export interface LandingPageProps {
  client: LandingPageApi;
  onSelectTask: (task: TaskRecord) => void;
}

const PREVIEW_COUNT = 3;

const HERO_LINE = "攻击推理";
const HERO_LINE_REST = "一图尽览";
const TYPE_INTERVAL_MS = 170;
const TYPE_DELAY_MS = 260;

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Types the hero line character by character, then reports completion. */
function useTypewriter(text: string): { shown: string; done: boolean } {
  const [count, setCount] = useState(() => (prefersReducedMotion() ? text.length : 0));

  useEffect(() => {
    if (prefersReducedMotion()) {
      setCount(text.length);
      return;
    }
    let interval: number | undefined;
    const delay = window.setTimeout(() => {
      interval = window.setInterval(() => {
        setCount((current) => {
          if (current >= text.length) {
            if (interval !== undefined) window.clearInterval(interval);
            return current;
          }
          return current + 1;
        });
      }, TYPE_INTERVAL_MS);
    }, TYPE_DELAY_MS);
    return () => {
      window.clearTimeout(delay);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [text]);

  return { shown: text.slice(0, count), done: count >= text.length };
}

/**
 * The three sampled cards repeat inside a doubled track so the marquee can
 * loop seamlessly even when the workspace only has a few tasks.
 */
function marqueeCards(tasks: readonly TaskRecord[]): TaskRecord[] {
  if (tasks.length === 0) return [];
  const repeats = Math.max(1, Math.ceil(6 / tasks.length));
  return Array.from({ length: repeats }, () => tasks).flat();
}

/** Fisher-Yates sample; returns all tasks when there are fewer than `count`. */
export function sampleTasks(tasks: readonly TaskRecord[], count = PREVIEW_COUNT): TaskRecord[] {
  const pool = [...tasks];
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    const current = pool[index];
    const other = pool[swap];
    if (current === undefined || other === undefined) continue;
    pool[index] = other;
    pool[swap] = current;
  }
  return pool.slice(0, count);
}

export function LandingPage({ client, onSelectTask }: LandingPageProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { shown, done } = useTypewriter(HERO_LINE);
  const cards = marqueeCards(tasks);

  const renderCard = (task: TaskRecord, key: string, clone: boolean) => (
    <button
      type="button"
      className="landing-card"
      key={key}
      onClick={() => onSelectTask(task)}
      tabIndex={clone ? -1 : undefined}
    >
      <span className="landing-card-top">
        <span className="landing-card-id">TASK / {task.id.slice(-6)}</span>
        <StatusBadge status={task.status} pauseReason={task.pauseReason} />
      </span>
      <span className="landing-card-title">{task.name}</span>
      <span className="landing-card-targets">{task.targets.join(" · ")}</span>
      <span className="landing-card-meta">
        <span>{task.chains.length} 个画布</span>
        <span>{formatTime(task.createdAt)}</span>
      </span>
    </button>
  );

  useEffect(() => {
    let active = true;
    client
      .listTasks()
      .then((records) => {
        if (active) {
          setTasks(sampleTasks(records));
          setError(null);
        }
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client]);

  return (
    <section className="landing" aria-label="首页">
      <div className="landing-hero">
        <p className="hero-kicker">Local workbench · v1</p>
        <h2 className="landing-title" aria-label="攻击推理，一图尽览">
          <span aria-hidden="true">
            <span className="landing-title-line landing-title-line-a">
              <span className="typewriter">{shown}</span>
              {done ? (
                <span className="title-guide" aria-hidden="true">
                  <svg
                    viewBox="0 0 120 40"
                    preserveAspectRatio="none"
                    focusable="false"
                    aria-hidden="true"
                  >
                    <path
                      d="M2 9 H86 L112 32"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      vectorEffect="non-scaling-stroke"
                    />
                    <path
                      d="M100 30 L112 32 L105 20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      vectorEffect="non-scaling-stroke"
                    />
                  </svg>
                </span>
              ) : (
                <span className="typewriter-caret" aria-hidden="true" />
              )}
            </span>
            <br />
            <em
              className={`landing-title-line landing-title-line-b landing-title-rest${
                done ? " is-revealed" : ""
              }`}
            >
              {[...HERO_LINE_REST].map((char, index) => (
                <span
                  className="title-char"
                  key={char}
                  style={{ animationDelay: `${index * 90}ms` }}
                >
                  {char}
                </span>
              ))}
            </em>
          </span>
        </h2>
        <p className="lede">
          AI Agent
          把每一步攻击动作写进结构化攻击图。人类不再阅读流水账，而是沿着一张可回放、可导出、可下钻的图，判断攻击到了哪里、证据是什么、下一步该做什么。
        </p>
      </div>

      {error !== null && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <p className="empty-hint" role="status">
          正在读取任务…
        </p>
      ) : tasks.length === 0 ? (
        <div className="landing-empty">
          <p>当前工作目录下还没有任务。</p>
          <a className="button button-primary" href="#/tasks">
            前往任务控制台
          </a>
        </div>
      ) : (
        <section className="landing-marquee" aria-label="随机任务预览">
          <div className="landing-marquee-track">
            <div className="landing-marquee-group">
              {cards.map((task, index) => renderCard(task, `a-${index}-${task.id}`, false))}
            </div>
            <div className="landing-marquee-group" aria-hidden="true">
              {cards.map((task, index) => renderCard(task, `b-${index}-${task.id}`, true))}
            </div>
          </div>
        </section>
      )}
    </section>
  );
}
