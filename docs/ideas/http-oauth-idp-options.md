# HTTP OAuth 외부 IdP 후보 조사 (채택 전)

- 조사 기준일 2026-12-17
- 상태 검토 중
- 관련 문서 [ADR-009](../adr/009-http-transport.md), [HTTP/OAuth 환경 변수](../reference.md#http--oauth-환경-변수---http-전용), [Gemini 연결 절차](../getting-started.md#gemini-웹-custom-connector-연결-streamable-http)

**의도**는 개인 workspace를 Gemini 웹에 연결하면서 `private-workspace-mcp --http`의 인증 방식을 유지하고 운영 부담을 줄이는 것이다. 로그인과 토큰 발급은 외부 Authorization Server가 맡는다. 아래 평가는 공급자 문서와 현재 서버 구현을 대조한 결과이며, Gemini 웹에서 실제 연결을 확인한 후보는 없다.

## 1. 후보별 비교

직접 호환 여부는 Gemini가 받은 `access_token`을 서버가 코드 변경 없이 검증할 수 있는지로 판단한다. Dynamic Client Registration(DCR)은 Gemini가 OAuth client를 자동 등록하는 기능이다. DCR을 지원해도 토큰 형식이 맞지 않으면 연결할 수 없다. 표의 "미확인"은 지원 여부를 판단할 근거가 부족하다는 뜻이다.

| 후보 | 현재 서버와 직접 호환 | DCR | 확인할 조건 |
|---|---|---|---|
| Auth0 Free | 설정 후 가능 | 지원 | API Identifier, resource 매핑, third-party 앱의 로그인 및 API 권한 |
| OCI IAM Identity Domains | 조건부 가능 | 미확인 | 도메인별 issuer와 discovery, resource와 audience 매핑, client 등록 |
| Pocket ID v3 | 설정 후 가능 | 미확인 | API resource URI, client별 권한, Gemini의 scope 요청 |
| Keycloak | 설정 후 가능 | 지원 | 등록 정책, access token의 audience mapper |
| Cloudflare Access Managed OAuth (beta) | 불가, 서버 변경 필요 | 지원 | `Cf-Access-Jwt-Assertion` 검증 모드 추가, Gemini의 `resource` 전송과 discovery |
| Cloudflare Access for SaaS (OIDC) | 미확인 | 미확인 | 실제 access token의 JWT 형식과 MCP 전용 audience |
| Cloudflare Workers (`@cloudflare/workers-oauth-provider`) | 기본 구현으로 불가 | 지원 | KV에서 조회하는 opaque access token |
| Google OAuth / GitHub OAuth App | 직접 불가 | 해당 없음 | 각 서비스 API용 사용자 토큰 |
| 서버 내장 OAuth Authorization Server | 별도 구현 필요 | 별도 구현 필요 | ADR-009의 범위 변경 필요 |

## 2. 연결에 필요한 조건

### MCP 서버의 토큰 검증

- [인증 코드](../../src/http/auth.ts)는 `Authorization: Bearer`로 받은 JWT의 비대칭 서명과 `iss`, `aud`, `exp`를 검증한다. `sub`는 `MCP_OAUTH_ALLOWED_SUBJECTS`에 있어야 하며, 필수 scope를 설정했다면 `scope` 문자열이나 `scp` 배열에 모두 포함되어야 한다.
- `aud`에는 MCP API 전용 식별자가 있어야 한다. 기본값은 정규화된 `MCP_HTTP_PUBLIC_URL`이다. 현재 검증기는 JWT의 `typ`을 검사하지 않으므로 로그인용 ID token의 audience인 OAuth Client ID를 그대로 지정하면 토큰 용도를 구분하지 못할 수 있다. [MCP 인가 명세](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)와 [RFC 8725 3.12절](https://www.rfc-editor.org/rfc/rfc8725.html#section-3.12)을 따른다.
- 서버는 OIDC 또는 RFC 8414 discovery에서 `jwks_uri`를 찾는다. `MCP_OAUTH_JWKS_URI`를 지정하면 서버의 키 주소 조회만 생략한다. [Protected Resource Metadata](../../src/http/server.ts)의 `authorization_servers`에는 여전히 `MCP_OAUTH_ISSUER`가 들어가므로 Gemini도 이 주소에서 인가 서버 정보를 찾을 수 있어야 한다.

### Gemini 웹의 client 등록

[Google OAuth 가이드](https://developers.google.com/connected-apps/mcp/oauth)는 authorization code 흐름과 PKCE, discovery에 필요한 필드, Google redirect URI 6개 패턴을 설명한다. 자동 등록에는 `registration_endpoint`가 필요하다. 수동 등록은 [Gemini의 Additional settings](https://developers.google.com/connected-apps/mcp/dev-mode/usage)에서 Client ID와 Client secret을 입력하고 IdP에 해당 커넥터의 실제 redirect URI를 등록한다.

Google이 안내한 6개 패턴은 운영, sandbox, test 호스트별 `/r/`와 `/a/` 경로다. 모든 DCR 요청이 6개를 한꺼번에 보내는지, Gemini가 콜백의 `iss`(RFC 9207)를 항상 요구하는지는 실제 등록 시 확인할 항목이다. 같은 가이드에는 RFC 8707 `resource` 파라미터에 대한 설명이 없다. Auth0의 audience 매핑과 Cloudflare Managed OAuth가 모두 `resource`에 의존하므로 Gemini가 이를 보내는지도 확인한다. 이와 별개로 MCP 서버는 JWT의 `iss`를 항상 검증한다.

## 3. 후보별 판단 근거

### Auth0 Free

MCP URL을 API Identifier로 등록하고 [Resource Parameter Compatibility Profile](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)을 켜야 RFC 8707 `resource`를 audience로 사용할 수 있다. DCR로 등록된 앱은 [third-party 앱의 접근 정책](https://auth0.com/docs/get-started/applications/third-party-applications/security-controls)을 적용받는다. 로그인에 쓸 domain-level connection과 API client grant를 함께 준비한다. 구체적인 설정은 [설치 가이드](../getting-started.md#gemini-웹-custom-connector-연결-streamable-http)에 둔다.

### OCI IAM Identity Domains

[OCI의 access token](https://docs.oracle.com/en-us/iaas/Content/Identity/api-getstarted/AccessToken.htm)은 resource 앱에 별도 audience를 설정하면 요청한 `resource`와 다른 `aud`를 담을 수 있다. 앱의 audience와 서버 설정을 맞춘다. [기본 issuer](https://docs.oracle.com/en-us/iaas/Content/Identity/oauth/update-oauth-settings.htm)는 `https://identity.oraclecloud.com`이다. 해당 tenant에서 JWT의 `iss`, discovery 응답의 `issuer`, `MCP_OAUTH_ISSUER`가 정확히 일치하고 Gemini가 올바른 도메인의 인가 엔드포인트를 찾는지 확인한다.

### Pocket ID v3와 Keycloak

- [Pocket ID](https://pocket-id.org/docs/guides/apis)는 자체 API의 resource URI와 권한을 등록하고 client에 접근을 허용하면 서명된 JWT access token을 발급한다. Gemini가 해당 `resource`와 `scope`를 요청하는지 확인한다.
- [Keycloak](https://www.keycloak.org/securing-apps/client-registration)은 DCR을 지원한다. realm의 등록 정책이 Gemini의 요청을 허용하는지, [audience mapper](https://www.keycloak.org/docs/latest/server_admin/index.html#_audience_setup)가 MCP 식별자를 access token에 넣는지 확인한다.
- 두 후보 모두 IdP의 HTTPS 노출, 패치, 백업과 장애 대응을 운영자가 맡는다.

### Cloudflare Access Managed OAuth

[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)를 켜면 Access가 self-hosted 앱 앞에서 OAuth Authorization Server 역할을 한다. DCR, 로그인, Access policy 검사는 Cloudflare가 처리하고 허용되지 않은 요청은 origin에 전달하지 않는다. [API schema](https://github.com/cloudflare/api-schemas)에는 beta로 표시되어 있다.

client가 받는 access token은 opaque 형식이다. Cloudflare는 이를 확인한 뒤 서명한 JWT를 `Cf-Access-Jwt-Assertion` 헤더로 origin에 보낸다. 현재 서버는 `Authorization: Bearer`의 JWT만 검증하므로 그대로는 연결할 수 없다. [Access JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)는 `RS256` 서명과 `iss`, `aud`, `sub`, `exp`를 포함하므로 기존 검증 로직과 설정을 다음 값으로 재사용할 수 있다.

| 설정 | 값 |
|---|---|
| `MCP_OAUTH_ISSUER` | `https://<team>.cloudflareaccess.com` |
| `MCP_OAUTH_JWKS_URI` | `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` |
| `MCP_OAUTH_AUDIENCE` | Access 앱의 AUD tag |
| `MCP_OAUTH_ALLOWED_SUBJECTS` | Access JWT의 `sub`. 사용자를 삭제했다가 다시 추가하면 값이 바뀐다 |

채택하려면 Bearer 방식과 구분되는 인증 모드를 추가하고 ADR-009에 Amendment를 남긴다. 설계할 때 다음을 정한다.

- Managed OAuth는 앱의 `401` 동작을 대체한다. 서버가 보내는 `WWW-Authenticate`와 Protected Resource Metadata를 이 모드에서 어떻게 처리할지 정한다.
- 문서의 JWT 예시에는 scope와 client ID가 없다. 실제 토큰도 같다면 `MCP_OAUTH_REQUIRED_SCOPES`를 쓸 수 없고 audit의 `client_id`에는 `sub`가 기록된다.
- hostname 전체를 Access로 보호하면 미인증 `/healthz`와 discovery 확인 절차가 달라질 수 있다.

Access 앱의 `oauth_configuration.dynamic_client_registration.allowed_uris`에는 Google이 안내한 redirect URI 패턴 6개를 등록한다. 경로 끝의 `/*`는 허용되는 형식이다. `cf` CLI에는 전용 옵션이 없으므로 `cf zero-trust access applications create --body '<json>'`처럼 요청 본문에 설정을 넣는다. `update`는 전체 설정을 교체하는 `PUT`이므로 기존 설정을 조회해 함께 보낸다. `--dry-run`은 알 수 없는 필드도 통과시키므로 설정이 유효하다는 근거로 쓰지 않는다.

### Cloudflare Access for SaaS와 Workers

- [Access for SaaS OIDC](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/)는 앱별 issuer와 JWKS를 제공한다. 이 정보만으로 MCP 전용 JWT access token 발급을 보장할 수 없다. 실제 `access_token`과 `id_token`의 audience가 분리되는지 먼저 확인한다. [자체 호스팅 앱의 Access JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/linked-apps/)는 `Cf-Access-Jwt-Assertion` 헤더로 전달되므로 현재 서버의 Bearer 인증과도 다르다.
- [Workers OAuth Provider](https://github.com/cloudflare/workers-oauth-provider)는 DCR과 PKCE를 지원한다. [기본 토큰 형식](https://github.com/cloudflare/workers-oauth-provider/blob/main/storage-schema.md)은 `{userId}:{grantId}:{random-secret}`이며 검증에 KV 조회가 필요하다. 이 구성만으로 외부 MCP 서버에 JWT와 검증용 JWKS를 제공할 수 없다.

### Google과 GitHub 로그인

[Google 사용자 access token](https://docs.cloud.google.com/docs/authentication/token-types)과 [GitHub OAuth App 토큰](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)은 각 서비스 API를 호출하는 데 쓰인다. Google의 `tokeninfo` 조회만으로는 MCP 전용 토큰이라는 조건을 만족할 수 없다. 두 계정을 로그인에 쓰려면 MCP 전용 JWT access token을 발급하는 인가 서버에 로그인 수단으로 연결한다.

## 4. 비용

2026-12-17에 확인한 공개 요금이다. 개인 1명이 쓰는 구성을 기준으로 한다.

| 항목 | Cloudflare Access | Auth0 |
|---|---|---|
| 무료 플랜 | [50명까지 $0](https://www.cloudflare.com/plans/zero-trust-services/) | [월 활성 사용자 25,000명까지 $0](https://auth0.com/pricing) |
| 다음 요금제 | 사용자당 월 $7 | 월 $35부터 |
| 결제 수단 등록 | [무료 플랜도 필요](https://developers.cloudflare.com/cloudflare-one/setup/) | custom domain을 쓸 때 필요 |

- Managed OAuth 문서에는 유료 플랜이나 추가 요금 조건이 없고, [출시 글](https://blog.cloudflare.com/managed-oauth-for-access)은 모든 Access 앱에서 지원한다고 설명한다. 무료 플랜에 포함된다고 명시한 문구는 찾지 못했으며 실제 활성화도 확인하지 않았다. beta 이후의 요금 안내도 찾지 못했다.
- Access는 [로그인한 사용자 수](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)로 seat를 계산한다. 한도를 넘으면 새 사용자의 로그인을 차단한다.
- [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)은 모든 플랜에서 쓸 수 있다. 고정된 공개 URL에 쓸 도메인 비용은 두 방식 모두 별도다.

## 5. 검토 우선순위와 확인 기준

서버의 인증 방식을 바꿀지에 따라 우선 후보가 달라진다. 개인용 요금은 양쪽 모두 $0으로 예상되므로 비용은 결정 기준이 되지 않는다.

- 서버를 그대로 두려면 Auth0 Free를 쓴다. 별도 IdP 배포 없이 DCR과 MCP 전용 JWT 발급을 함께 구성할 수 있다.
- 서버 변경을 받아들일 수 있으면 Cloudflare Access Managed OAuth를 쓴다. Tunnel과 로그인을 한 곳에서 관리하고 허용되지 않은 요청을 origin 앞에서 막는다. 대신 Cloudflare 의존이 커지고 beta 기능에 기대게 된다.

**추천: Cloudflare Access Managed OAuth를 먼저 시험한다 - 이유는 설치 가이드가 이미 Cloudflare Tunnel을 전제로 하고, 서버를 고치기 전에 Gemini 로그인까지 확인할 수 있기 때문이다.** 로그인이나 무료 플랜 활성화에 실패하면 Auth0 Free로 진행한다. 기존 OCI 계정을 우선 활용한다면 OCI IAM의 discovery와 수동 등록부터 확인한다. 직접 운영할 계획이라면 Pocket ID v3와 Keycloak을 비교한다.

Managed OAuth는 서버를 고치기 전에 테스트용 Access 앱과 Tunnel로 Gemini 로그인을 시도한다. 로그인 뒤 서버 audit에 `http_rejected`(`401`)가 남으면 요청이 Access를 통과해 origin에 도달한 것이다. `reason`이 `invalid_token`이면 `Authorization` 헤더도 origin에 전달된 것이고, `missing_token`이면 유효한 Bearer 헤더가 전달되지 않은 것이다.

후보를 채택하기 전에 읽기 전용 테스트 workspace에서 다음을 확인한다.

1. Gemini가 공개 MCP URL에서 discovery를 거쳐 client 등록과 로그인을 완료한다.
2. 허용한 계정으로 `get_workspace_info`가 성공하고 audit에 예상한 `subject`와 `client_id`가 남는다. 토큰 원문과 client secret은 기록하지 않는다.
3. 다른 API용 토큰과 ID token은 `401`, 허용 목록 밖 사용자의 유효한 MCP 토큰은 `403`으로 거부된다.
4. 짧은 access token 수명이 끝난 뒤 토큰 갱신 또는 재인증을 거쳐 같은 호출이 성공한다.
