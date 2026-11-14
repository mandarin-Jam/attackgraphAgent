# 登录接口 SQL 注入

严重程度：critical（CVSS 9.1）

## 证据

`POST /login` 的 `username` 参数可注入 SQL。
