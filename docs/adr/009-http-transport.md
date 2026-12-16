# ADR-009 — Streamable HTTP Transport and OAuth 2.0/2.1 Resource Server

* Status: Accepted (2026-12-16)
* Date: 2026-12-16
* Scope: Remote MCP over Streamable HTTP와 외부 IdP 기반 OAuth 2.0/2.1 Resource Server 인증

## 1. Context & Intent

지금까지 `private-workspace-mcp`는 `stdio` transport 전용으로 동작했다(ADR-001 §3·§16·§17, M83). ChatGPT는 OpenAI Secure MCP Tunnel(`tunnel-client`)이 인증과 outbound HTTPS 연결을 대신 맡아 주고, Claude Code·Claude Desktop은 로컬 child process나 SSH 뒤의 stdio로 연결한다.

그러나 **Gemini 웹 Custom Connector(`gemini.google.com/customize/connectors`)** 같은 원격 HTTPS MCP client는 `stdio`를 직접 실행하지 못하고, 외부에서 접근 가능한 `https://` **Streamable HTTP** endpoint와 **OAuth 2.0/2.1** 인증을 요구한다.

**의도**: 개인 머신(단일 운영자, self-host)의 workspace를 `cloudflared` 등 HTTPS 터널 뒤에 띄워 Gemini 웹 및 다른 표준 Remote MCP client에 안전하게 연결한다. 기존 `stdio` 경로와 이 저장소의 보안 불변식(workspace 고정, `PathGuard`, deny 목록, 내용 기반 secret 차단, 기본 read-only, revision 기반 atomic write, host 경로 비노출, audit)은 그대로 유지한다.

## 2. Goals, Non-Goals, Anti-Goals

### Goals

1. **기존 `stdio` 무회귀**: 인자 없이 실행하면 기존 `stdio` 서버로 동작한다(`tunnel-client`, 로컬 MCP client, `pnpm e2e:tunnel` 유지).
2. **Streamable HTTP opt-in 지원**: 명시적 `--http` CLI 플래그로 Streamable HTTP MCP 서버를 띄운다. `@modelcontextprotocol/server`의 `createMcpHandler`를 사용해 `2026-07-28` modern과 `2025-era` stateless fallback을 단일 `McpServerFactory`로 동시에 서빙한다.
3. **표준 MCP OAuth 2.0/2.1 Resource Server**: 서버는 Resource Server 역할만 수행하고 로그인·토큰 발급은 외부 IdP(Authorization Server)에 위임한다. RFC 9728 Protected Resource Metadata(`/.well-known/oauth-protected-resource`)와 `401 WWW-Authenticate` 챌린지, JWKS 기반 JWT Bearer 토큰 검증을 제공한다.
4. **단일 운영자 주체 제한**: 외부 IdP의 임의의 계정이 아니라 운영자가 허용한 `sub` 클레임 목록(`MCP_OAUTH_ALLOWED_SUBJECTS`)에 속한 토큰만 통과시킨다.
5. **보안·audit 일관성**: HTTP에서도 기존 tool·보안 계층을 그대로 적용하고, audit에 호출자 주체(`subject`, `client_id`)와 인증 거부 이벤트를 기록한다.
6. **단일 번들 배포 유지**: `pnpm bundle`의 `release/index.mjs` + `THIRD_PARTY_LICENSES.txt` 구조를 유지한다.

### Non-Goals

- **내장 OAuth Authorization Server**: 로그인 화면, 비밀번호 관리, authorization code/token 발급, Dynamic Client Registration(DCR) 구현은 서버에 넣지 않는다.
- **서버 자체 TLS 종료**: TLS 인증서 관리와 공개 포트 노출은 `cloudflared` 같은 앞단 터널이나 리버스 프록시에 위임한다.
- **다중 사용자 권한 분리(RBAC)**: 사용자별 workspace 분리나 role 기반 read-write 분리는 다루지 않는다(단일 운영자 전제).
- **Opaque Token Introspection (RFC 7662)**: 초기 범위는 JWKS 기반 JWT 검증에 한정한다.
- **Stateful 2025-era HTTP 세션 / Legacy SSE (`/sse` + `/messages`)**: 이 서버는 server-initiated notification/subscription을 쓰지 않으므로 `createMcpHandler`의 기본 stateless serving으로 충분하다.

### Anti-Goals

- 인증 없이 공개 HTTP endpoint를 기본으로 열거나, 설정 누락 시 인증을 건너뛰는 동작(fail-open).
- 서명이 유효한 외부 IdP의 **다른 사용자** 토큰이 개인 workspace에 접근할 수 있는 상태(`MCP_OAUTH_ALLOWED_SUBJECTS` 생략 허용 등).
- `alg: none` 또는 대칭키 알고리즘(`HS256` 등)을 허용해 algorithm-confusion 공격에 노출되는 것.
- HTTP 오류 응답이나 discovery 문서에 host 절대 경로, Node 내부 오류 메시지, raw Bearer 토큰이 노출되는 것.
- 기본 바인딩이 `0.0.0.0`이거나 `Host`/`Origin` 검증 없이 DNS rebinding에 노출되는 것.

## 3. Approaches Considered

### Approach A — 공식 `@modelcontextprotocol/node` + `jose` (채택)

- HTTP 브릿지: Node 26 내장 `node:http` 서버에 `@modelcontextprotocol/node`의 `toNodeHandler`를 붙여 기존 `@modelcontextprotocol/server`의 `createMcpHandler`와 연결한다.
- JWT/JWKS 검증: zero-dependency 표준 라이브러리 `jose`(`createRemoteJWKSet`, `jwtVerify`)로 서명·알고리즘·`iss`/`aud`/`exp`/`nbf`·JWKS 캐시·키 회전·cooldown을 처리한다.
- **트레이드오프**: runtime 의존성 2개(`@modelcontextprotocol/node`, `jose`)가 추가되지만, 둘 다 순수 ESM·MIT이며 암호 검증과 Node↔Web SSE 스트리밍·abort 경계의 구현 실수 위험이 가장 낮다.

### Approach B — 무의존성 직접 구현 (`node:http` + `node:crypto`) (기각)

- `IncomingMessage`/`ServerResponse` ↔ Web `Request`/`Response` 브릿지와 JWS/JWKS 캐시·검증기를 직접 구현한다.
- **기각 이유**: 의존성 0개 장점이 있으나, 암호 검증과 SSE 스트리밍·backpressure·abort 전파의 엣지 케이스를 직접 책임져야 해 보안·안정성 리스크 대비 실익이 작다.

### Approach C — 내장 OAuth 2.1 AS 또는 HTTP 프레임워크(Express/Hono) 도입 (기각)

- **기각 이유**: 내장 AS는 로그인 CSRF·세션·토큰 저장 공격 표면을 서버에 끌어들이고 표준 MCP Resource Server 분리 원칙에 어긋난다. HTTP 프레임워크는 ADR-001 §6에 반하며 엔드포인트 2~3개에 과하다.

**결정**: 사용자가 **Approach A**를 선택했다.

## 4. Architecture & Contracts

```text
┌─────────────────────────────┐      OAuth 2.1 (PKCE / DCR or Static Client)
│ Gemini Web / Remote Client  │ ─────────────────────────────────────────────▶ ┌───────────────────────┐
└──────────────┬──────────────┘                                                │ External IdP (AS)     │
               │ HTTPS (Streamable HTTP + Authorization: Bearer <JWT>)         │ e.g. Auth0 / OIDC     │
               ▼                                                               └───────────▲───────────┘
┌──────────────────────────────┐                                                           │ JWKS (HTTPS)
│ HTTPS Tunnel / Reverse Proxy │  (TLS termination, e.g. cloudflared)                      │
└──────────────┬───────────────┘                                                           │
               │ HTTP to 127.0.0.1:<port>                                                  │
               ▼                                                                           │
┌──────────────────────────────────────────────────────────────────────────────────────────┴───────────┐
│ private-workspace-mcp --http                                                                         │
│   Host/Origin check ─▶ Rate limit ─▶ /.well-known/oauth-protected-resource* (public)                 │
│                                  ─▶ /healthz (public)                                                │
│                                  ─▶ <mcp-path>: Bearer JWT (jose JWKS + sub allowlist + scopes)      │
│                                                 ─▶ createMcpHandler ─▶ createServerFactory(ctx)      │
│                                                 ─▶ PathGuard / Deny / ContentScan / Git / Audit      │
└──────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 CLI 계약

기존 플래그를 유지하고 `--http`를 추가한다.

| 인자 | 동작 |
|------|------|
| (없음) | `stdio` MCP 서버 실행 (기존과 동일) |
| `--http` | Streamable HTTP MCP 서버 실행 |
| `--check` | `stdio` 기준 설정 검증 후 종료 (기존과 동일) |
| `--http --check` | workspace + HTTP/OAuth 설정 검증 후 요약 출력하고 종료 (네트워크 호출 없음) |
| `--version` | 버전 출력 (다른 플래그와 조합 불가) |

- 그 밖의 플래그·조합(`--version --http` 등)은 usage 출력 후 exit 2.
- `MCP_HTTP_*` 및 `MCP_OAUTH_*` 환경 변수는 `--http` 모드(serve 및 `--http --check`)에서만 읽고 검증한다. `stdio` 모드에서는 무시한다.
- HTTP 모드 startup 줄은 `private-workspace-mcp <version>+<build> listening on http://<host>:<port><mcp-path> (...)` 형식으로 stderr에 출력한다(host workspace 절대 경로는 출력하지 않음; `--http --check`는 기존 `--check`와 같이 운영자 stderr에 canonical root와 해석된 HTTP/OAuth 요약을 출력).

### 4.2 환경 변수 (HTTP/OAuth)

모두 `--http` 모드 전용이며, 잘못된 값이나 필수 값 누락은 startup에서 fail-closed(exit 1)한다.

| env | 필수 | 기본값 | 검증 및 설명 |
|-----|------|--------|-------------|
| `MCP_HTTP_PUBLIC_URL` | 필수 | (없음) | 외부 클라이언트가 접속하는 MCP endpoint의 공개 URL(예: `https://mcp.example.com/mcp`). `https:` 필수(로컬 테스트용 `localhost`·`127.0.0.1`만 `http:` 허용). query·fragment 금지. pathname은 `/healthz` 및 `/.well-known/*`와 충돌 금지. trailing slash는 루트 `/` 외에는 제거해 정규화. |
| `MCP_HTTP_HOST` | 선택 | `127.0.0.1` | listen bind 주소. `127.0.0.1`·`::1`·`localhost` 외 주소 지정 시 startup stderr에 non-loopback 경고 출력. |
| `MCP_HTTP_PORT` | 선택 | `3000` | `1`~`65535` 정수. |
| `MCP_HTTP_ALLOWED_ORIGINS` | 선택 | (없음) | 브라우저 기반 MCP client(예: 로컬 MCP Inspector)를 위한 추가 허용 `Origin` hostname 목록(쉼표 구분, scheme/port 없는 hostname, IPv6는 `[::1]` 형식). 기본 허용 목록은 `MCP_HTTP_PUBLIC_URL`의 hostname. |
| `MCP_HTTP_RATE_LIMIT_PER_MIN` | 선택 | `120` | 프로세스 전역 분당 최대 HTTP 요청 수(양의 정수). 초과 시 `429 Too Many Requests` + `Retry-After`. |
| `MCP_OAUTH_ISSUER` | 필수 | (없음) | 외부 IdP의 Issuer URL(예: `https://tenant.example.com/`). `https:` 필수(`localhost`·`127.0.0.1`만 `http:` 허용). query·fragment 금지. |
| `MCP_OAUTH_ALLOWED_SUBJECTS` | 필수 | (없음) | 쉼표 구분 허용 JWT `sub` 목록. 빈 값·빈 항목·중복 항목 거부. 최소 1개 필수. |
| `MCP_OAUTH_AUDIENCE` | 선택 | 정규화된 `MCP_HTTP_PUBLIC_URL` | 기대하는 JWT `aud` 값(비어 있지 않은 문자열). RFC 8707 resource indicator가 기본이며, Cloudflare Access 등 `aud`가 URL이 아닌 IdP에서 오버라이드. |
| `MCP_OAUTH_JWKS_URI` | 선택 | startup discovery로 조회 | JWKS URL. `https:` 필수(`localhost`·`127.0.0.1`만 `http:` 허용), query·fragment 금지. 미설정 시 startup에서 `MCP_OAUTH_ISSUER`의 OIDC/OAuth discovery로 조회. |
| `MCP_OAUTH_REQUIRED_SCOPES` | 선택 | (없음) | 쉼표 또는 공백 구분 필수 OAuth scope 목록. OAuth scope-token 문법 검증. |
| `MCP_OAUTH_ALGORITHMS` | 선택 | `RS256,RS384,RS512,PS256,PS384,PS512,ES256,ES384,ES512,EdDSA` | 쉼표 구분 허용 비대칭 JWS 알고리즘 목록. 이 기본 집합에 없는 값(`none`, `HS256` 등 대칭키 포함)은 startup 거부. |

### 4.3 HTTP 라우팅 & Discovery

- **정규화 MCP 경로**: `mcpPath` = `MCP_HTTP_PUBLIC_URL`의 pathname (예: `/mcp`, 루트면 `/`).
- **Protected Resource Metadata (RFC 9728)** — 미인증, `GET`·`HEAD`·`OPTIONS` 허용, 그 외 `405`:
  - 경로 1 (path-aware): `/.well-known/oauth-protected-resource<mcpPath>` (`mcpPath === '/'`이면 `/.well-known/oauth-protected-resource`)
  - 경로 2 (root fallback): `mcpPath !== '/'`일 때도 `/.well-known/oauth-protected-resource` 요청에 동일한 문서를 반환(루트 경로를 조회하는 클라이언트 호환).
  - 응답 헤더: `Content-Type: application/json`, `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=300`.
  - 응답 JSON:
    ```json
    {
      "resource": "<정규화된 MCP_HTTP_PUBLIC_URL>",
      "authorization_servers": ["<MCP_OAUTH_ISSUER>"],
      "bearer_methods_supported": ["header"],
      "resource_name": "private-workspace-mcp"
    }
    ```
    (`MCP_OAUTH_REQUIRED_SCOPES`가 설정돼 있으면 `"scopes_supported": [...]` 포함.)
- **Health Check** — 미인증, `GET`·`HEAD`만 허용(그 외 `405`):
  - `GET /healthz` → `200 OK` `{"status":"ok"}`. workspace/host/OAuth 정보 미포함.
- **MCP Endpoint (`<mcpPath>`)**:
  - `OPTIONS`: `Origin` 헤더가 있고 허용 목록에 포함되면 CORS preflight `204` (`Access-Control-Allow-Origin: <origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id, Last-Event-ID`). 허용되지 않은 `Origin`은 `403`. `Origin` 헤더가 없는 `OPTIONS`는 preflight가 아니므로 `405 Method Not Allowed` (`Allow: GET, POST, DELETE`). *(설계자 결정)*
  - `GET` / `POST` / `DELETE`: 아래 4.4 인증 통과 후 `createMcpHandler`로 전달. (stateless fallback이므로 2025-era `GET`/`DELETE`는 SDK가 `405` 반환.)
  - **실제 응답 및 오류 응답의 CORS 헤더** *(설계자 결정)*: `<mcpPath>`에 들어온 요청에 허용 목록의 `Origin` 헤더가 있으면, 정상 응답뿐 아니라 오류 응답(`401`, `403`, `405`, `413`, `429`, `503`)에도 `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`, `Access-Control-Expose-Headers: WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version, Retry-After`를 부착한다(브라우저 기반 MCP client가 `401`/`403`의 `WWW-Authenticate` 챌린지를 읽어 OAuth discovery를 시작할 수 있게 함). 허용되지 않은 `Origin`에는 CORS 헤더를 붙이지 않는다.
- **그 외 경로**: `404 Not Found` (`{"error":"not_found"}`).

### 4.4 보안 경계 (요청 처리 순서)

모든 HTTP 요청은 다음 순서를 통과한다.

1. **Host 헤더 검증**: `@modelcontextprotocol/server`의 `hostHeaderValidationResponse` 적용. 허용 hostname은 `MCP_HTTP_PUBLIC_URL`의 hostname과, `MCP_HTTP_HOST`가 loopback(`127.0.0.1`, `::1`, `localhost`)이면 `localhost`·`127.0.0.1`·`[::1]`을 포함하고 non-loopback이면 `MCP_HTTP_HOST`를 포함한다. 실패 시 `403`.
2. **Rate Limit**: 전역 분당 요청 제한(`MCP_HTTP_RATE_LIMIT_PER_MIN`, `/healthz` 제외). 초과 시 `429 Too Many Requests` + `Retry-After` 헤더 + audit 기록.
3. **Public 경로 분기**: `/.well-known/oauth-protected-resource*`와 `/healthz`는 인증 없이 응답.
4. **Origin 헤더 검증**: `Origin` 헤더가 있는 경우에만 `@modelcontextprotocol/server`의 `originValidationResponse` 적용(비브라우저 MCP 클라이언트는 `Origin`을 보내지 않아 통과). 허용 hostname은 `MCP_HTTP_PUBLIC_URL`의 hostname + `MCP_HTTP_ALLOWED_ORIGINS`. 실패 시 `403` + audit 기록.
5. **Bearer JWT 인증 (`<mcpPath>`)**:
   - **SDK 연동 방식** *(설계자 결정)*: `@modelcontextprotocol/server`의 `requireBearerAuth`는 `expiresAt`을 0초 tolerance로 재검사하고, `requiredScopes`를 호출자 `sub` 검증보다 먼저 평가하며, `AccessDenied`를 `400`으로 매핑하고, 토큰 누락과 검증 실패를 구분하지 않는다. 따라서 Bearer 헤더 파싱과 아래 검증 파이프라인은 `src/http/auth.ts`에서 직접 수행하고, `401`/`403 insufficient_scope` 챌린지 응답 생성에만 SDK의 `bearerAuthChallengeResponse`와 `getOAuthProtectedResourceMetadataUrl(publicUrl)`를 재사용한다.
   - `Authorization` 헤더 검사: 누락되거나 `Bearer <token>` 형식이 아니면 `401 invalid_token` + `WWW-Authenticate` (`reason: 'missing_token'`).
   - JWKS 해결: `MCP_OAUTH_JWKS_URI` 미설정 시 startup에서 아래 순서로 discovery(timeout 5s):
     1. OIDC: `<issuer-without-trailing-slash>/.well-known/openid-configuration`
     2. RFC 8414: `<issuer-origin>/.well-known/oauth-authorization-server<issuer-path>`
     - 응답의 `issuer`가 설정된 `MCP_OAUTH_ISSUER`와 정확히 일치해야 하며(mix-up 방어), `jwks_uri`는 `https:`(로컬 테스트 제외)여야 한다. 실패 시 startup 중단(fail-closed).
   - `jose` `createRemoteJWKSet(jwksUrl, { cooldownDuration: 30_000, cacheMaxAge: 600_000, timeoutDuration: 5_000 })`로 키 캐시 및 unknown-kid DoS 완화.
   - 검증 순서 (`jwtVerify(token, jwks, { issuer, audience, algorithms, clockTolerance: 30 })`):
     1. **서명·클레임 검증**: `exp` 클레임 필수(없거나 만료 시 거부), `sub` 비어 있지 않은 문자열 필수. 토큰 오류(서명 불일치, 만료, `iss`/`aud` 불일치, `JWKSNoMatchingKey`, malformed JWT 등)는 `401 invalid_token` + `WWW-Authenticate` (`reason: 'invalid_token'`).
     2. **런타임 JWKS 업스트림 장애 분리** *(설계자 결정)*: 네트워크 오류·5초 타임아웃·IdP 5xx·응답 파싱 실패 등 업스트림 JWKS 조회 장애는 `401` 대신 **`503 Service Unavailable`** (`Retry-After: 5`, `{"error":"temporarily_unavailable","error_description":"authentication service temporarily unavailable"}`, `reason: 'jwks_unavailable'`)을 반환한다(일시적 IdP 장애로 클라이언트가 정상 OAuth 세션을 파기하고 재로그인을 강제하는 문제 방지).
     3. **주체(`sub`) allowlist 검사 (scope 검사보다 먼저)**: `sub`가 `MCP_OAUTH_ALLOWED_SUBJECTS`에 없으면 **403 Forbidden** (`{"error":"access_denied","error_description":"subject is not allowed"}`, `reason: 'subject_not_allowed'`)으로 거부한다(비허용 사용자에게 필수 scope 정보를 드러내지 않고, `401` 재인증 루프도 방지).
     4. **Scope 검사**: `MCP_OAUTH_REQUIRED_SCOPES`가 설정돼 있으면 토큰의 `scope`(공백 분리 문자열) 또는 `scp`(문자열 배열)에서 모든 필수 scope가 확인돼야 하며, 부족 시 `403 insufficient_scope` + `WWW-Authenticate` (`reason: 'insufficient_scope'`) 반환.
   - 검증 성공 시 `AuthInfo` 구성:
     - `token`: verified token (SDK 계약 충족용, 로그·audit·tool 응답에 절대 노출하지 않음)
     - `clientId`: `azp` → `client_id` → `sub` 순으로 추출한 비어 있지 않은 문자열
     - `scopes`: 추출된 scope 배열
     - `expiresAt`: JWT `exp` (Unix epoch seconds)
     - `extra`: `{ subject: payload.sub }`
6. **Request Body 상한**: `createMcpHandler`의 `maxRequestBodySize`를 `Math.max(4_194_304, config.limits.maxWriteBytes + 1_048_576)`로 설정(초과 시 `413`).
7. **MCP 실행**: `createMcpHandler`가 `createServerFactory(config, audit, runner)`에 `ctx` (`{ era, authInfo, requestInfo }`)를 넘겨 요청별 `McpServer`를 만들고 기존 tool을 실행한다.

**Amendment (2026-12-17):** Cloudflare Access Managed OAuth를 지원하기 위해 JWT를 읽을 헤더를 고르는 `MCP_OAUTH_TOKEN_SOURCE`를 추가한다. 기본값 `authorization`은 위 동작과 같다. Managed OAuth는 client에 opaque token을 주고 origin에는 서명한 JWT를 `Cf-Access-Jwt-Assertion`으로 보내므로, `cloudflare-access`에서는 이 헤더만 읽고 `Authorization`은 무시한다. 두 헤더를 함께 시도하지 않는다. 헤더 이름을 자유롭게 받는 설정은 신뢰할 수 없는 헤더를 고를 수 있어 두지 않는다. 서명, `iss`, `aud`, `exp`, `sub` 검증과 오류 응답은 두 방식이 같다. `cloudflare-access`에서는 `MCP_OAUTH_AUDIENCE`(Access 앱의 AUD tag)가 필수이고, assertion에 scope가 없으므로 `MCP_OAUTH_REQUIRED_SCOPES`를 거부한다. 세부 결정은 implementation notes M89.

### 4.5 Audit & 에러 비노출

- `createServerFactory` 시그니처를 `(ctx?: McpRequestContext) => McpServer`로 확장한다(기존 zero-arg 호출과 호환).
- `ctx?.authInfo`가 존재하면 `audit` sink를 래핑해 모든 `tool_call` `AuditRecord`에 다음 optional 필드를 자동 추가한다(기존 tool 12개 수정 불필요):
  - `subject?: string` (`authInfo.extra.subject`)
  - `client_id?: string` (`authInfo.clientId`)
- 인증·보안 거부 및 업스트림 인증 장애 이벤트도 동일 `AuditSink`로 JSONL 기록한다:
  ```ts
  export interface HttpSecurityAuditRecord {
    event: 'http_rejected';
    timestamp: string;
    status: 401 | 403 | 429 | 503;
    reason:
      | 'missing_token'
      | 'invalid_token'
      | 'jwks_unavailable'
      | 'subject_not_allowed'
      | 'insufficient_scope'
      | 'invalid_host'
      | 'invalid_origin'
      | 'rate_limited';
    method: string;
    path: string;
    subject?: string;   // 서명 검증 후 거절(subject_not_allowed, insufficient_scope)일 때만
    client_id?: string;
  }
  ```
- raw Bearer 토큰, `Authorization` 헤더 원문, `jose` 내부 스택/오류 원문, host 절대 경로는 HTTP 응답과 audit·stderr 어디에도 남기지 않는다(보안 불변식 4·6).

### 4.6 Server Lifecycle & Timeouts

- `node:http` 서버 타임아웃: `headersTimeout = 10_000`, `keepAliveTimeout = 60_000`, `requestTimeout = Math.max(30_000, config.limits.requestTimeoutMs + 10_000)`.
- `SIGINT` / `SIGTERM` 종료 시:
  - `httpServer.close()`로 신규 연결 중단, `mcpHandler.close()`로 in-flight 요청 정리, `runner?.killAll()`로 git process group 종료, 3초 유예 후 종료.
  - **중요**: `stdio`와 달리 HTTP 모드에서는 `process.stdin.on('end', shutdown)`을 등록하지 않는다(systemd/launchd/container daemon에서 stdin EOF로 즉시 종료되는 함정 방지).

### 4.7 문서 갱신 범위

- `docs/adr/001-architecture.md`: §3, §16, §17, §20, §21에 `Amendment` 추가(원문 유지).
- `docs/implementation-notes.md`: HTTP/OAuth 세부 결정을 새 M 항목으로 기록하고 M83에 대체 표시.
- `docs/reference.md`: `--http` CLI, `MCP_HTTP_*`·`MCP_OAUTH_*` 환경 변수, HTTP audit 이벤트 추가.
- `docs/security.md`: HTTP/OAuth Resource Server 방어 계층 및 잔여 위험(외부 IdP 신뢰, 앞단 터널 TLS, Gemini에서의 `read-write` 승인 주의) 추가.
- `docs/getting-started.md`: `cloudflared` + 외부 IdP(Auth0 무료 플랜 기준 설정 예시 포함) + Gemini 웹 Custom Connector 등록 절차 추가.

## 5. Known Limitations (수용한 잔여 위험)

- **외부 IdP 보안 경계**: 토큰 발급과 사용자 인증 강도(MFA 등)는 전적으로 선택한 외부 IdP에 의존한다. IdP 계정이 탈취되면 이 서버 접근도 가능하다.
- **앞단 터널/프록시 신뢰**: 서버는 HTTP 평문으로 loopback에서 받으므로, 터널·프록시가 TLS를 올바르게 종료하고 내부 loopback 접근 권한이 OS 수준에서 보호되어야 한다.
- **전역 Rate Limit**: 터널 뒤에서는 모든 TCP 연결의 원격 주소가 `127.0.0.1`이므로 IP별 구분 없이 프로세스 전역 제한을 적용한다. `X-Forwarded-For`는 신뢰하지 않는다.
- **Stateless 토큰 해지 지연**: JWT 검증은 JWKS 로컬 서명 확인이라, 외부 IdP에서 토큰을 즉시 취소(revoke)하더라도 `exp` 만료 전까지는 유효하다. IdP에서 짧은 access token TTL(예: 5~15분) + refresh token 구성을 권장한다.
- **Gemini 웹의 write 승인 동작**: ChatGPT와 마찬가지로 client 쪽 tool 실행 확인 UX는 Google이 제어한다. 확인 없는 쓰기를 원하지 않는 workspace는 `read-only`(기본값)로 둔다.

## 6. Left to the Builder

- `src/http/` 하위 모듈 구조 및 내부 함수 분리.
- Rate limiter 알고리즘 세부(fixed window vs sliding window/token bucket).
- 단위·통합 테스트용 로컬 mock OIDC/JWKS 서버 구현 세부(ephemeral RSA/EC 키쌍 생성, 테스트 중 `http://127.0.0.1:<port>` 사용).
- `pnpm bundle` 시 `@modelcontextprotocol/node`와 `jose`의 `THIRD_PARTY_LICENSES.txt` 자동 수집 확인 및 필요한 경우 notice 보강.
