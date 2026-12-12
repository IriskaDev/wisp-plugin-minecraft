<!-- MODULE: example-user-auth -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-05-25 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 用户认证模块（示例）

> 本文件为业务模块文档**示例**，展示完成自动分析后的最终形态。文件名以 `_` 开头，会被分析器忽略，不会被覆盖。

---

## 功能概述

<!-- CONTENT_START: overview -->
负责系统的用户身份认证与会话管理，提供以下能力：

- 账号密码登录、登出
- OAuth2 第三方登录（GitHub / Google）
- JWT Token 签发与刷新
- 会话黑名单与强制登出
- 双因素认证（2FA）
<!-- CONTENT_END: overview -->

---

## 数据流向

<!-- CONTENT_START: data_flow -->
```mermaid
sequenceDiagram
    participant C as Client
    participant API as auth API
    participant DB as user DB
    participant R as Redis (Session)
    C->>API: POST /login (username, password)
    API->>DB: SELECT user WHERE name=?
    DB-->>API: user record
    API->>API: bcrypt.compare(pwd, hash)
    API->>R: SETEX session:<jti> ttl
    API-->>C: { access_token, refresh_token }
```
<!-- CONTENT_END: data_flow -->

---

## 核心接口

<!-- CONTENT_START: core_interfaces -->
| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/api/v1/auth/login` | 账号密码登录 |
| `POST` | `/api/v1/auth/logout` | 登出当前会话 |
| `POST` | `/api/v1/auth/refresh` | 用 refresh_token 换新的 access_token |
| `GET`  | `/api/v1/auth/me` | 获取当前登录用户信息 |
| `POST` | `/api/v1/auth/2fa/verify` | 校验 2FA 验证码 |

**关键函数**：

```ts
// src/auth/service.ts
export async function login(username: string, password: string): Promise<TokenPair>
export async function refresh(refreshToken: string): Promise<TokenPair>
export async function verifyAccessToken(token: string): Promise<UserClaims>
```
<!-- CONTENT_END: core_interfaces -->

---

## 依赖关系

<!-- CONTENT_START: dependencies -->
**上游依赖（本模块依赖）**：
- `user` 模块：读取用户基本信息与密码哈希
- `redis-client` 模块：会话存储与令牌黑名单
- 第三方：`bcrypt`、`jsonwebtoken`、`passport-oauth2`

**下游使用方（依赖本模块）**：
- `api-gateway`：所有受保护路由调用 `verifyAccessToken`
- `admin-panel`：调用 `/auth/me` 拉取当前管理员信息
- `notification`：依据 `UserClaims` 推送站内通知
<!-- CONTENT_END: dependencies -->

---

## 关键数据结构

<!-- CONTENT_START: data_structures -->
```ts
interface TokenPair {
  access_token: string;   // 短期，默认 15 分钟
  refresh_token: string;  // 长期，默认 7 天，支持滚动续期
  token_type: 'Bearer';
  expires_in: number;
}

interface UserClaims {
  sub: string;            // 用户 ID
  username: string;
  roles: string[];
  jti: string;            // JWT ID，用于黑名单查询
  iat: number;
  exp: number;
}
```
<!-- CONTENT_END: data_structures -->

---

## 注意事项

<!-- CONTENT_START: caution -->
- **密码哈希**：必须使用 `bcrypt`（cost ≥ 12），禁止使用 MD5 / SHA1
- **Token 校验**：所有 API 必须经 `verifyAccessToken` 校验后再访问业务逻辑
- **黑名单**：登出时务必把 `jti` 写入 Redis，TTL 等于 token 剩余有效期
- **2FA**：开启 2FA 的用户必须在 `/login` 之后调用 `/2fa/verify` 才能拿到正式 access_token
- **跨模块字段不要直传**：禁止把 `password_hash` 字段透传到 `user` 模块以外的地方
<!-- CONTENT_END: caution -->

---

## 相关文件

<!-- CONTENT_START: related_files -->
- `src/auth/controller.ts` — HTTP 入口
- `src/auth/service.ts` — 业务逻辑
- `src/auth/jwt.ts` — Token 签发与校验
- `src/auth/oauth.ts` — 第三方登录
- `src/auth/2fa.ts` — 双因素认证
- `tests/auth/*.spec.ts` — 单元测试
<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->
- 本文件为模板示例，仅用于演示业务模块文档应有的形态
- 实际项目中由 `09-模块分析` 流程自动生成或手动维护
<!-- CONTENT_END: notes -->
