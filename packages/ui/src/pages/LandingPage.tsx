import { useEffect, useState } from "react";

/** 首页：打字机动效的主视觉。 */

const HERO_LINE = "攻击推理";
const HERO_LINE_REST = "一图尽览";
const TYPE_INTERVAL_MS = 170;
const TYPE_DELAY_MS = 260;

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

export function LandingPage() {
  const { shown, done } = useTypewriter(HERO_LINE);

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
    </section>
  );
}
