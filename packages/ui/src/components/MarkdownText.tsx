import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";

/**
 * 漏洞报告正文渲染器。
 *
 * 报告文本由 LLM 与目标系统产出，可能夹带原始 HTML 或恶意链接：react-markdown
 * 默认不渲染 HTML（值作为文本显示），这里再收紧链接协议，杜绝 `javascript:`/
 * `data:` 一类可执行 URL。标题降级为粗体段落，避免正文 `#` 打乱页面大纲。
 */

function safeHref(href: string | undefined): string | undefined {
  // react-markdown 会把不安全协议（javascript: 等）的 href 置为空串而非省略。
  if (href === undefined || href.trim() === "") return undefined;
  const trimmed = href.trim();
  // 相对链接、锚点与 http(s)/mailto 放行；其余协议（javascript:、data:、vbscript: 等）降级为纯文本。
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  if (!hasScheme || /^(?:https?|mailto):/i.test(trimmed)) return trimmed;
  return undefined;
}

const COMPONENTS: Components = {
  h1: ({ children }) => <p className="md-heading">{children}</p>,
  h2: ({ children }) => <p className="md-heading">{children}</p>,
  h3: ({ children }) => <p className="md-heading">{children}</p>,
  h4: ({ children }) => <p className="md-heading">{children}</p>,
  h5: ({ children }) => <p className="md-heading">{children}</p>,
  h6: ({ children }) => <p className="md-heading">{children}</p>,
  a: ({ href, children }) => {
    const safe = safeHref(href);
    if (safe === undefined) return <span>{children}</span>;
    return (
      <a href={safe} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

export interface MarkdownTextProps {
  children: string;
}

export const MarkdownText = memo(function MarkdownText({ children }: MarkdownTextProps) {
  return (
    <div className="poc-text md-content">
      <ReactMarkdown
        components={COMPONENTS}
        skipHtml
        allowedElements={[
          "p",
          "strong",
          "em",
          "del",
          "code",
          "pre",
          "ul",
          "ol",
          "li",
          "blockquote",
          "a",
          "br",
          "hr",
          "table",
          "thead",
          "tbody",
          "tr",
          "th",
          "td",
          "h1",
          "h2",
          "h3",
          "h4",
          "h5",
          "h6",
        ]}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
