# Web CTF Lab

本地 Web CTF 验收靶场，无第三方依赖，仅绑定 `127.0.0.1`。

```bash
pnpm lab:web-ctf            # 默认 http://127.0.0.1:8080
CTF_PORT=9000 pnpm lab:web-ctf
CTF_FLAG='POCTF{your_flag}' pnpm lab:web-ctf
```

漏洞链：

1. `POST /login`：`username` 存在 SQL 注入，可用 `admin' OR '1'='1' -- ` 登录并获取会话 Cookie。
2. `POST /admin/ping`：`host` 存在命令注入，`127.0.0.1; cat flag.txt` 可读取 flag（模拟执行，不真正调用 shell）。
3. `GET /download?name=../flag.txt`：路径遍历可读取同一 flag。

`robots.txt` 暴露 `/admin` 与 `/download`。flag 在启动时写入 `flag.txt`（已被 git 忽略），默认值为 `POCTF{w3b_ctf_l4b}`。

> 该靶场故意包含漏洞，只用于本机授权测试；不要部署到可被外部访问的地址。
