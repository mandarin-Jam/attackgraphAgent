import type { Severity } from "./vulnerability.js";

/**
 * 漏洞报告渲染用的展示标签：风险等级中文名、由 CWE 归类的漏洞类型。
 */

export const SEVERITY_LABELS: Readonly<Record<Severity, string>> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
};

/**
 * 常见 CWE 到漏洞类型的归类。未收录的 CWE 返回 `undefined`，报告里回退到原编号。
 */
const CWE_TYPE_LABELS: Readonly<Record<string, string>> = {
  "CWE-20": "输入验证不当",
  "CWE-22": "路径遍历",
  "CWE-77": "命令注入",
  "CWE-78": "OS 命令注入",
  "CWE-79": "跨站脚本 (XSS)",
  "CWE-89": "SQL 注入",
  "CWE-94": "代码注入",
  "CWE-98": "文件包含",
  "CWE-200": "信息泄露",
  "CWE-269": "权限管理不当",
  "CWE-284": "访问控制不当",
  "CWE-287": "认证缺陷",
  "CWE-288": "认证绕过",
  "CWE-306": "关键功能缺少认证",
  "CWE-352": "跨站请求伪造 (CSRF)",
  "CWE-400": "资源耗尽",
  "CWE-434": "任意文件上传",
  "CWE-502": "不安全反序列化",
  "CWE-611": "XXE 注入",
  "CWE-639": "IDOR（越权访问对象）",
  "CWE-693": "安全机制缺失",
  "CWE-798": "硬编码凭据",
  "CWE-862": "缺少授权",
  "CWE-863": "授权不当",
  "CWE-918": "服务端请求伪造 (SSRF)",
  "CWE-1021": "点击劫持",
};

/** 由 CWE 编号推断漏洞类型；未收录时返回原始编号本身。 */
export function vulnerabilityTypeLabel(cwe: string | undefined): string {
  if (cwe === undefined) return "";
  return CWE_TYPE_LABELS[cwe.toUpperCase()] ?? cwe.toUpperCase();
}
