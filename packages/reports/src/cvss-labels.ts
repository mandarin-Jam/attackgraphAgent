import type { CvssBreakdown } from "./vulnerability.js";

/**
 * CVSS v3.1 指标的中文标签。服务端 Markdown 与前端详情面板共用同一份映射，
 * 避免两处措辞不一致。
 */

export const ATTACK_VECTOR_LABELS: Record<CvssBreakdown["attack_vector"], string> = {
  N: "网络 (N)",
  A: "相邻网络 (A)",
  L: "本地 (L)",
  P: "物理 (P)",
};

export const COMPLEXITY_LABELS: Record<CvssBreakdown["attack_complexity"], string> = {
  L: "低 (L)",
  H: "高 (H)",
};

export const PRIVILEGES_LABELS: Record<CvssBreakdown["privileges_required"], string> = {
  N: "无需权限 (N)",
  L: "低权限 (L)",
  H: "高权限 (H)",
};

export const INTERACTION_LABELS: Record<CvssBreakdown["user_interaction"], string> = {
  N: "无需交互 (N)",
  R: "需要交互 (R)",
};

export const SCOPE_LABELS: Record<CvssBreakdown["scope"], string> = {
  U: "不变 (U)",
  C: "改变 (C)",
};

/** 影响维度取值标签（C/I/A 共用）。 */
export const CIA_LABELS: Record<"H" | "L" | "N", string> = {
  H: "高 (H)",
  L: "低 (L)",
  N: "无 (N)",
};

export interface CvssMetricEntry {
  /** 指标缩写，如 "AV"。 */
  key: string;
  /** 指标中文名，如 "攻击向量"。 */
  label: string;
  /** 带取值的完整中文标签，如 "网络 (N)"。 */
  value: string;
}

/** 按固定顺序列出八项基础指标，供 UI 与 Markdown 表格渲染。 */
export function cvssMetricEntries(breakdown: CvssBreakdown): CvssMetricEntry[] {
  return [
    { key: "AV", label: "攻击向量", value: ATTACK_VECTOR_LABELS[breakdown.attack_vector] },
    { key: "AC", label: "攻击复杂度", value: COMPLEXITY_LABELS[breakdown.attack_complexity] },
    {
      key: "PR",
      label: "所需权限",
      value: PRIVILEGES_LABELS[breakdown.privileges_required],
    },
    { key: "UI", label: "用户交互", value: INTERACTION_LABELS[breakdown.user_interaction] },
    { key: "S", label: "影响范围", value: SCOPE_LABELS[breakdown.scope] },
    { key: "C", label: "机密性", value: CIA_LABELS[breakdown.confidentiality] },
    { key: "I", label: "完整性", value: CIA_LABELS[breakdown.integrity] },
    { key: "A", label: "可用性", value: CIA_LABELS[breakdown.availability] },
  ];
}
