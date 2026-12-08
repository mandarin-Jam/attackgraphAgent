import type { McpServerConfig } from "@attackgraph/shared";

/**
 * 配置页里的 MCP 服务器编辑器。
 *
 * 所有字段都是普通对象，父组件整体交给 `updateConfig({ mcp: { servers } })`；
 * 这里只负责编辑与增删，不做网络或持久化。
 */

export interface McpServersEditorProps {
  servers: readonly McpServerConfig[];
  onChange: (servers: McpServerConfig[]) => void;
  disabled?: boolean;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function emptyServer(index: number): McpServerConfig {
  return { name: `mcp${index + 1}`, command: "", args: [] };
}

/** 把逗号/空白分隔的 args 文本变成数组。 */
function parseArgs(text: string): string[] {
  const matches = text.match(/"[^"]*"|\S+/g) ?? [];
  return matches.map((token) => token.replace(/^"|"$/g, ""));
}

/** 一组环境变量以 `KEY=VALUE` 每行一条。 */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return env;
}

function envText(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

function patchServer(
  servers: readonly McpServerConfig[],
  index: number,
  patch: Partial<McpServerConfig>,
): McpServerConfig[] {
  return servers.map((server, current) =>
    current === index ? ({ ...server, ...patch } as McpServerConfig) : server,
  );
}

export function McpServersEditor({ servers, onChange, disabled = false }: McpServersEditorProps) {
  const nameErrorAt = servers.findIndex(
    (server, index) =>
      !NAME_PATTERN.test(server.name) ||
      servers.findIndex((other) => other.name === server.name) !== index,
  );

  return (
    <div className="config-form">
      {servers.length === 0 && (
        <p className="config-hint">
          尚未配置 MCP 服务器。添加后，任务运行时其工具会以「名称_工具名」的形式提供给 Agent。
        </p>
      )}

      {servers.map((server, index) => {
        const isCommand = server.command !== undefined;
        const transport = isCommand ? "stdio" : (server.transport ?? "http");
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: editors are positional and unnamed rows have no stable id
          <div className="mcp-server" key={index}>
            <div className="mcp-server-head">
              <label className="config-field">
                <span>名称</span>
                <input
                  type="text"
                  value={server.name}
                  placeholder="例如 files"
                  disabled={disabled}
                  onChange={(event) =>
                    onChange(patchServer(servers, index, { name: event.target.value.trim() }))
                  }
                />
              </label>
              <label className="config-field mcp-enabled">
                <span>
                  <input
                    type="checkbox"
                    checked={server.enabled !== false}
                    disabled={disabled}
                    onChange={(event) =>
                      onChange(patchServer(servers, index, { enabled: event.target.checked }))
                    }
                  />
                  启用
                </span>
              </label>
              <button
                type="button"
                className="button button-small"
                disabled={disabled}
                aria-label={`删除 MCP 服务器 ${server.name}`}
                onClick={() => onChange(servers.filter((_, current) => current !== index))}
              >
                删除
              </button>
            </div>

            <label className="config-field">
              <span>传输方式</span>
              <select
                value={transport}
                disabled={disabled}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === "stdio") {
                    // 切到 stdio：移除 url/transport，补一个空 command。
                    const { url: _url, transport: _transport, ...rest } = server;
                    onChange(
                      servers.map((item, current) =>
                        current === index ? { ...rest, command: item.command ?? "" } : item,
                      ),
                    );
                  } else {
                    const { command: _command, args: _args, ...rest } = server;
                    onChange(
                      servers.map((item, current) =>
                        current === index
                          ? { ...rest, url: item.url ?? "", transport: next as "http" | "sse" }
                          : item,
                      ),
                    );
                  }
                }}
              >
                <option value="stdio">stdio（本地进程）</option>
                <option value="http">http（Streamable HTTP）</option>
                <option value="sse">sse（Server-Sent Events）</option>
              </select>
            </label>

            {isCommand ? (
              <>
                <label className="config-field">
                  <span>命令</span>
                  <input
                    type="text"
                    value={server.command ?? ""}
                    placeholder="例如 npx 或 /usr/bin/node"
                    disabled={disabled}
                    onChange={(event) =>
                      onChange(patchServer(servers, index, { command: event.target.value }))
                    }
                  />
                </label>
                <label className="config-field">
                  <span>参数（空格分隔，含空格的用引号）</span>
                  <input
                    type="text"
                    value={(server.args ?? []).join(" ")}
                    placeholder="-y @modelcontextprotocol/server-filesystem /workspace"
                    disabled={disabled}
                    onChange={(event) =>
                      onChange(patchServer(servers, index, { args: parseArgs(event.target.value) }))
                    }
                  />
                </label>
              </>
            ) : (
              <label className="config-field">
                <span>地址</span>
                <input
                  type="text"
                  value={server.url ?? ""}
                  placeholder="https://mcp.example.com/mcp"
                  disabled={disabled}
                  onChange={(event) =>
                    onChange(patchServer(servers, index, { url: event.target.value }))
                  }
                />
              </label>
            )}

            <label className="config-field">
              <span>环境变量 / HTTP 头（每行 KEY=VALUE，可选）</span>
              <textarea
                rows={2}
                value={envText(server.env)}
                placeholder="API_KEY=xxx"
                disabled={disabled}
                onChange={(event) => {
                  const env = parseEnv(event.target.value);
                  onChange(
                    patchServer(servers, index, {
                      env: Object.keys(env).length === 0 ? undefined : env,
                    }),
                  );
                }}
              />
            </label>

            <label className="config-field">
              <span>工具白名单（逗号分隔，留空表示全部）</span>
              <input
                type="text"
                value={(server.tools ?? []).join(", ")}
                placeholder="read_file, write_file"
                disabled={disabled}
                onChange={(event) => {
                  const tools = event.target.value
                    .split(",")
                    .map((item) => item.trim())
                    .filter((item) => item !== "");
                  onChange(
                    patchServer(servers, index, {
                      tools: tools.length === 0 ? undefined : tools,
                    }),
                  );
                }}
              />
            </label>

            {nameErrorAt === index && (
              <p className="config-req">
                名称需唯一且只能包含字母、数字、下划线、短横线（≤32 字符）。
              </p>
            )}
          </div>
        );
      })}

      <button
        type="button"
        className="button button-small"
        disabled={disabled || servers.length >= 32}
        onClick={() => onChange([...servers, emptyServer(servers.length)])}
      >
        添加 MCP 服务器
      </button>
    </div>
  );
}
