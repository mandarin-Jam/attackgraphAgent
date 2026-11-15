import type { GraphEdge, GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { buildNoteDiscussionContext, buildUserProxyInstructions } from "./note-discussion.js";

function node(overrides: Partial<GraphNode> & Pick<GraphNode, "id">): GraphNode {
  return {
    type: "action",
    status: "success",
    title: overrides.id,
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function edge(from: string, to: string, overrides: Partial<GraphEdge> = {}): GraphEdge {
  return { from, to, kind: "success", label: "", style: "", ...overrides };
}

function projection(nodes: GraphNode[], edges: GraphEdge[] = []): GraphProjection {
  return {
    chain: "root",
    title: "测试画布",
    agent: "tester",
    nodes,
    edges,
    revision: 7,
  };
}

const note = node({
  id: "U1",
  type: "note",
  status: "ready",
  title: "补充方向",
  lines: ["先检查 /rest/user/login 的 JWT 处理", "关注 SQLi 可能性"],
  anchor: "N2",
});

const anchor = node({
  id: "N2",
  title: "登录接口",
  lines: ["POST /rest/user/login", "返回 200 + token"],
});

const upstream = node({ id: "N1", type: "observation", title: "发现登录页", lines: ["/login"] });
const downstream = node({
  id: "N3",
  type: "suspicion",
  title: "疑似注入点",
  lines: ["email 参数"],
});

describe("buildNoteDiscussionContext", () => {
  it("prioritises the note, its anchor, and one-hop neighbours", () => {
    const context = buildNoteDiscussionContext(
      projection(
        [upstream, anchor, note, downstream],
        [edge("N1", "N2", { label: "发现" }), edge("N2", "N3", { kind: "partial" })],
      ),
      "U1",
    );

    expect(context.noteId).toBe("U1");
    expect(context.anchor).toMatchObject({ id: "N2", title: "登录接口" });
    // Note first, then bound node, then inbound and outbound neighbours.
    expect(context.text.indexOf("U1")).toBeLessThan(context.text.indexOf("## 绑定节点"));
    expect(context.text).toContain("先检查 /rest/user/login 的 JWT 处理");
    expect(context.text).toContain("N1");
    expect(context.text).toContain("N3");
    expect(context.text).toContain("N1 → N2");
    expect(context.text).toContain("N2 → N3");
    expect(context.text).toContain("revision: 7");
    expect(context.stats).toMatchObject({ truncated: false });
    expect(context.stats.nodes).toBeGreaterThanOrEqual(3);
    expect(context.stats.edges).toBe(2);
  });

  it("is deterministic and bounded under a tight budget", () => {
    const options = { maxChars: 260, maxLineChars: 40, maxNeighbors: 2 };
    const input = projection(
      [upstream, anchor, note, downstream],
      [edge("N1", "N2"), edge("N2", "N3")],
    );

    const first = buildNoteDiscussionContext(input, "U1", options);
    const second = buildNoteDiscussionContext(input, "U1", options);

    expect(first.text).toBe(second.text);
    expect(first.stats.truncated).toBe(true);
    expect(first.text.length).toBeLessThanOrEqual(260);
    expect(first.text).toContain("已按预算截断");
  });

  it("skips archived neighbours and archived edges", () => {
    const archived = node({ id: "N9", title: "归档节点", archived: true });
    const context = buildNoteDiscussionContext(
      projection(
        [upstream, anchor, note, downstream, archived],
        [edge("N1", "N2"), edge("N9", "N2")],
      ),
      "U1",
    );

    expect(context.text).not.toContain("N9");
    expect(context.stats.edges).toBe(1);
  });

  it("rejects missing notes, non-note nodes, empty notes, and broken anchors", () => {
    expect(() => buildNoteDiscussionContext(projection([anchor]), "U9")).toThrow(/注释节点不存在/);
    expect(() => buildNoteDiscussionContext(projection([anchor]), "N2")).toThrow(/只有注释节点/);

    const empty = node({ id: "U1", type: "note", title: "空", lines: [], anchor: "N2" });
    expect(() => buildNoteDiscussionContext(projection([anchor, empty]), "U1")).toThrow(
      /注释内容为空/,
    );

    const unbound = node({ id: "U1", type: "note", title: "无绑定", lines: ["x"] });
    expect(() => buildNoteDiscussionContext(projection([unbound]), "U1")).toThrow(/未绑定节点/);

    const missing = node({ id: "U1", type: "note", title: "悬空", lines: ["x"], anchor: "N9" });
    expect(() => buildNoteDiscussionContext(projection([note, missing]), "U1")).toThrow(
      /绑定节点不存在或已归档/,
    );

    const archivedAnchor = node({ id: "N2", title: "已归档", archived: true });
    const noteOnArchived = node({
      id: "U1",
      type: "note",
      title: "绑定归档",
      lines: ["x"],
      anchor: "N2",
    });
    expect(() =>
      buildNoteDiscussionContext(projection([archivedAnchor, noteOnArchived]), "U1"),
    ).toThrow(/绑定节点不存在或已归档/);
  });
});

describe("buildUserProxyInstructions", () => {
  it("limits the proxy to communication and embeds the frozen context", () => {
    const context = buildNoteDiscussionContext(
      projection([upstream, anchor, note], [edge("N1", "N2")]),
      "U1",
    );
    const instructions = buildUserProxyInstructions(context, {
      id: "root",
      name: "root",
      chain: "root",
    });

    expect(instructions).toContain("用户通信代理");
    expect(instructions).toContain("只有一个工具 communicate");
    expect(instructions).toContain("不能新增、修改或删除图节点");
    expect(instructions).toContain("没有回执");
    expect(instructions).toContain("不要声称已经执行");
    expect(instructions).toContain("冻结的图上下文");
    expect(instructions).toContain("先检查 /rest/user/login 的 JWT 处理");
    expect(instructions).toContain("chain：root");
  });
});
