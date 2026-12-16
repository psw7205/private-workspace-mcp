# 시작하기

내 머신의 project directory를 ChatGPT에 연결하는 전체 절차다.

```mermaid
flowchart LR
  A["1. 설치"] --> B["2. 설정 확인<br/>--check"] --> C["3. tunnel profile"] --> D["4. daemon 실행"] --> E["5. ChatGPT connector"]
```

- [준비물](#준비물)
- [먼저 로컬에서 써 보기](#먼저-로컬에서-써-보기) (선택)
- [1. 설치](#1-설치)
- [2. 설정 확인](#2-설정-확인)
- [3. tunnel profile 만들기](#3-tunnel-profile-만들기)
- [4. daemon 실행](#4-daemon-실행)
- [5. ChatGPT connector 연결](#5-chatgpt-connector-연결)
- [Gemini 웹 Custom Connector 연결 (Streamable HTTP)](#gemini-웹-custom-connector-연결-streamable-http)
- [다른 MCP client에서 쓰기](#다른-mcp-client에서-쓰기)
- [업그레이드와 rollback](#업그레이드와-rollback)
- [여러 repo와 여러 머신](#여러-repo와-여러-머신)
- [container로 격리하기](#container로-격리하기)
- [문제 해결](#문제-해결)

## 준비물

| 항목 | 용도 |
|------|------|
| Node 26 | 서버 실행. 예시는 [mise](https://mise.jdx.dev)로 설치한 node를 `$(mise which node)`로 가리킨다 |
| [`gh`](https://cli.github.com) | release 다운로드와 attestation 검증 |
| `tunnel-client` | OpenAI Secure MCP Tunnel client. `brew install openai/tools/tunnel-client`. Linux는 [release](https://github.com/openai/tunnel-client/releases)의 `tunnel-client-v<version>-linux-<arch>.zip`을 `SHA256SUMS.txt`로 확인하고 압축을 푼 파일을 한 directory에 둔다(`tunnel-client-runtime-*`에는 `init`이 없다). ChatGPT 연결(3~5절)에만 필요하다 |
| OpenAI Platform의 tunnel ID와 runtime API key | Platform > Tunnels. admin key가 아니라 runtime key. ChatGPT 연결에만 필요하다 |
| agent 전용 directory | workspace root. filesystem root와 home은 거부된다 |

## 먼저 로컬에서 써 보기

tunnel 없이 [MCP Inspector](https://github.com/modelcontextprotocol/inspector)로 tool을 직접 호출해 볼 수 있다. source checkout에서 build한다.

```sh
mise install          # Node 26, pnpm (mise.toml)
pnpm install --frozen-lockfile
pnpm build
npx @modelcontextprotocol/inspector -e WORKSPACE_ROOT="$PWD" -- node dist/index.js
```

서버 환경 변수는 `-e`로 넘긴다. 기본은 read-only다. 쓰기 tool까지 보려면 `-e WORKSPACE_MODE=read-write`를, Git tool까지 보려면 `-e WORKSPACE_GIT=read-only`를 더한다.

![MCP Inspector에서 search_text 호출](assets/inspector-search-text.png)

## 1. 설치

daemon을 띄울 머신에는 GitHub Release의 `index.mjs` 하나만 설치한다. runtime dependency가 bundle에 들어 있어 Node 26 외에 source, pnpm, `node_modules`가 필요 없다. 버전마다 directory를 두고 `current` symlink로 가리킨다.

```sh
VERSION=v0.2.0
DIR="$HOME/.local/share/private-workspace-mcp"
mkdir -p "$DIR/$VERSION" && cd "$DIR/$VERSION"
gh release download "$VERSION" --repo psw7205/private-workspace-mcp
shasum -a 256 -c SHA256SUMS
gh attestation verify index.mjs --repo psw7205/private-workspace-mcp
ln -sfn "$VERSION" "$DIR/current"
$(mise which node) "$DIR/current/index.mjs" --version
```

- `gh attestation verify`는 파일이 이 repo의 release workflow에서 build됐는지 Sigstore 서명으로 확인한다. checksum만으로는 Release asset이 바뀐 경우를 막지 못한다.
- bundle은 minify하지 않는다. release된 파일을 그대로 읽고 감사할 수 있다.
- release 대신 source checkout을 쓰려면 checkout에서 `pnpm install:local`을 실행한다. tracked 파일에 commit하지 않은 변경이 없어야 하고, typecheck·test·bundle이 통과하면 bundle을 같은 directory의 `v<version>-<commit>`에 설치한 뒤 `current`를 옮긴다. 설치 위치는 `PRIVATE_WORKSPACE_MCP_INSTALL_DIR`로 바꿀 수 있다. macOS와 Linux만 지원한다.

아래에서 쓰는 자리표시자:

| 자리표시자 | 값 |
|-----------|-----|
| `<entry>` | `$HOME/.local/share/private-workspace-mcp/current/index.mjs`(release 설치와 `pnpm install:local` 공통) |
| `<project>` | agent 전용 directory의 절대 경로(filesystem root와 home은 거부됨) |
| `<audit-dir>` | workspace 밖의 기존 directory. 빼면 audit은 `tunnel-client` 로그로 간다 |

## 2. 설정 확인

profile에 넣을 env와 entry 그대로 `--check`를 실행한다. 서버를 띄우지 않고 startup과 같은 검증만 한 뒤, 해석된 workspace root(canonical 경로)와 mode, limit, audit 출력처를 stderr에 요약한다. 설정이 틀리면 startup과 같은 오류를 내고 exit 1이다. audit file을 지정했다면 그 파일과 부모 directory의 쓰기 권한도 확인한다. audit file은 만들지 않는다.

```sh
env WORKSPACE_ROOT=<project> WORKSPACE_MODE=read-write WORKSPACE_AUDIT_LOG=<audit-dir>/audit.jsonl $(mise which node) <entry> --check
```

node는 `$(mise which node)`로 절대 경로를 넣는다. `tunnel-client`를 띄우는 shell에 mise가 활성화돼 있지 않으면 PATH의 `node`가 Node 26이 아닐 수 있다. 모든 설정은 [`reference.md`](reference.md#환경-변수)에 있다.

## 3. tunnel profile 만들기

tunnel ID와 runtime API key는 source checkout의 `.env`에 둔다. `.env`는 git에 올라가지 않는다.

```sh
cp .env.example .env    # TUNNEL_ID, API_KEY 입력
```

profile은 한 번만 만든다. profile은 `~/.config/tunnel-client/`에 머신별로 저장되고 절대 경로가 들어가므로 git으로 옮겨지지 않는다.

```sh
set -a && . ./.env && set +a
tunnel-client init --sample sample_mcp_stdio_local --profile workspace-mcp \
  --tunnel-id "$TUNNEL_ID" \
  --mcp-command "env -u CONTROL_PLANE_API_KEY -u OPENAI_API_KEY WORKSPACE_ROOT=<project> WORKSPACE_MODE=read-write WORKSPACE_AUDIT_LOG=<audit-dir>/audit.jsonl $(mise which node) <entry>"
```

- child는 `tunnel-client`의 환경 변수를 상속하고, child의 stderr는 `tunnel-client` 로그로 전달된다(`tunnel-client` 0.0.14에서 확인). 그래서 서버 설정은 command에 명시하고, `env -u`로 runtime key를 child에 넘기지 않는다.
- 경로와 mode를 바꾸려면 `tunnel-client profiles edit workspace-mcp`로 고친다. 고칠 때도 같은 env로 `--check`를 먼저 돌린다.
- sample은 상태 페이지 port를 `health.listen_addr: "127.0.0.1:8080"`으로 만든다. 8080은 다른 개발 서버가 흔히 쓰는 port라, 같은 명령으로 `127.0.0.1:47801`처럼 잘 쓰지 않는 port로 바꾼다. 아래 URL은 이 값을 기준으로 한다.

## 4. daemon 실행

실행할 때마다 `.env`의 `API_KEY`를 `CONTROL_PLANE_API_KEY`로 넘긴다. subshell에서 원래 이름을 지우므로 child에는 key가 전달되지 않는다.

```sh
( set -a && . ./.env && set +a
  export CONTROL_PLANE_API_KEY="$API_KEY"
  unset TUNNEL_ID API_KEY
  tunnel-client doctor --profile workspace-mcp --explain && exec tunnel-client run --profile workspace-mcp )
```

- tunnel ID는 `init`이 profile에 적어 두므로 넘기지 않는다. `tunnel-client` 설정 우선순위는 flags > 환경 변수 > profile YAML이라 `CONTROL_PLANE_TUNNEL_ID`를 export하면 profile의 `tunnel_id`를 덮어쓴다.
- `run`이 떠 있는 동안에만 ChatGPT가 tool을 호출할 수 있다. 상태는 `http://127.0.0.1:47801/ui`와 `/readyz`로 본다(3절에서 정한 `health.listen_addr`).

### 서비스로 실행

terminal을 열어 두지 않고 로그인 시 자동으로 띄우려면 `tunnel-client run`을 OS 서비스로 등록한다. 서비스 환경에는 `.env`, shell profile, mise가 없으므로 key는 파일로 넘기고 실행 파일은 절대 경로로 적는다.

1. runtime key를 권한 `0600` 파일에 두고 profile이 그 파일을 읽게 한다. `tunnel-client profiles edit workspace-mcp`로 `control_plane.api_key`를 `"env:CONTROL_PLANE_API_KEY"`에서 `"file:<key-file>"`로 바꾼다. key가 환경 변수에 없으므로 child에도 전달되지 않는다.

   ```sh
   ( umask 077 && set -a && . ./.env && set +a && printf '%s' "$API_KEY" > <key-file> )
   tunnel-client doctor --profile workspace-mcp --explain
   ```

2. profile의 `--mcp-command`에 든 node가 절대 경로인지 확인한다. 3절의 `$(mise which node)`는 `init` 때 절대 경로로 풀려 들어간다. mise로 Node를 올려 경로가 바뀌면 profile도 고친다.
3. 서비스를 등록한다. `<tunnel-client>`는 `command -v tunnel-client`의 절대 경로, `<log-dir>`는 workspace 밖의 기존 directory다. 서버 stderr와 audit(파일을 지정하지 않았다면)도 이 로그로 간다.

macOS(launchd): `~/Library/LaunchAgents/<label>.plist`. `<label>`은 `com.example.tunnel-client.workspace-mcp`처럼 reverse-DNS 이름을 쓴다.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string><label></string>
  <key>ProgramArguments</key>
  <array>
    <string><tunnel-client></string><string>run</string><string>--profile</string><string>workspace-mcp</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string><log-dir>/workspace-mcp.log</string>
  <key>StandardErrorPath</key><string><log-dir>/workspace-mcp.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist   # 등록하고 시작
launchctl kickstart -k gui/$(id -u)/<label>                            # 재시작
launchctl bootout gui/$(id -u)/<label>                                 # 멈추고 등록 해제
```

Linux(systemd user unit): `~/.config/systemd/user/tunnel-client-workspace-mcp.service`. 로그는 `journalctl --user -u tunnel-client-workspace-mcp`로 본다.

```ini
[Unit]
Description=tunnel-client (workspace-mcp)

[Service]
ExecStart=<tunnel-client> run --profile workspace-mcp
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now tunnel-client-workspace-mcp
systemctl --user restart tunnel-client-workspace-mcp
```

- 한 tunnel에는 instance 하나만 띄운다. 서비스로 옮기기 전에 terminal에서 띄운 `run`을 멈춘다.
- 재시작한 뒤 `/readyz`와 로그의 `private-workspace-mcp <version>+<build> listening on stdio (workspace "<name>", <mode>)` 줄로 새 설정이 적용됐는지 본다. `<build>`는 bundle한 commit이고 MCP client에서는 `get_workspace_info`의 `server_build`로 보인다. release면 그 tag의 commit, `pnpm install:local`이면 `readlink "$DIR/current"`가 가리키는 `v<version>-<commit>`의 commit과 같아야 한다. 다르면 `current`만 바뀌고 daemon은 이전 build로 떠 있는 것이다.
- linger가 꺼져 있으면(systemd 기본값) user unit은 그 사용자의 login session이 있는 동안만 돈다. 마지막 session이 끝나면 user manager와 함께 멈추고, 부팅 뒤에는 로그인할 때까지 뜨지 않는다. SSH 로그아웃 뒤에도 띄워 두려면 `sudo loginctl enable-linger "$USER"`를 한 번 실행한다.

## 5. ChatGPT connector 연결

`run`이 healthy인 동안 ChatGPT에서 connector를 만든다.

1. Settings > Security and login에서 Developer mode를 켠다.
2. https://chatgpt.com/plugins 에서 새 connector를 추가하고 Connection으로 Tunnel을 골라 tunnel을 선택한다(또는 `tunnel_id` 입력).
3. 인증은 **인증 없음(No authentication)**을 고른다. 이 서버는 OAuth를 구현하지 않으므로 OAuth를 고르면 "does not implement OAuth" 오류가 난다. 접근 통제는 OpenAI의 tunnel 권한이 맡는다(ADR 17 Amendment).
4. tool 8개(`WORKSPACE_GIT=read-only`면 12개)가 발견되는지 확인한다.
5. 새 대화에서 "workspace 정보를 보여줘"처럼 물어 `get_workspace_info`가 호출되는지 본다.

write tool 호출 확인은 끄지 않는다. 다만 ChatGPT는 확인 없이 쓰기 tool을 실행할 수도 있다([`security.md`](security.md#prompt-injection과-client-승인)).

Responses API에서는 `tools: [{"type": "mcp", "server_label": "private_workspace", "tunnel_id": "tunnel_..."}]`로 같은 tunnel을 쓸 수 있다(`server_url`은 쓰지 않음).

## Gemini 웹 Custom Connector 연결 (Streamable HTTP)

Gemini 웹(`gemini.google.com/customize/connectors`) 같은 원격 HTTPS MCP client에는 `--http` 모드로 연결한다(ADR-009). 서버는 OAuth 2.0/2.1 Resource Server 역할만 맡고, 로그인·토큰 발급은 외부 IdP(예: Auth0), HTTPS 노출은 Cloudflare Tunnel(`cloudflared`)에 맡긴다.

### 1. 외부 IdP 준비 (Auth0 무료 플랜 예시)

1. Auth0 Dashboard의 **Applications > APIs > Create API**에서 MCP 전용 API를 만든다. **Identifier**는 정규화된 `MCP_HTTP_PUBLIC_URL`과 일치시킨다(예: `https://mcp.example.com/mcp`). 서명 알고리즘은 `RS256`을 사용하고 access token 수명은 짧게 둔다(예: 300~900초). 로그인 상태를 유지하려면 refresh token 발급도 설정한다.
2. tenant의 **Settings > Advanced**에서 [Resource Parameter Compatibility Profile](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)을 켠다. Gemini가 보내는 `resource`가 API Identifier와 일치해야 MCP 전용 `aud`가 발급된다.
3. Gemini가 client를 자동 등록하도록 하려면 **OIDC Dynamic Application Registration**을 켠다. [DCR을 열면 누구나 이 tenant에 앱을 등록할 수 있다](https://support.auth0.com/center/s/article/Dynamic-Client-Registration). 자동 등록된 앱은 다음 두 조건을 모두 충족해야 한다.
   - 본인이 사용할 로그인 수단을 [domain-level connection](https://support.auth0.com/center/s/article/error-enabling-domain-connection-for-a-third-party-application)으로 설정한다.
   - MCP API가 `Allow All`이어도 [third-party 앱에 client grant](https://auth0.com/docs/get-started/applications/third-party-applications/security-controls)가 필요하다. 앱별로 권한을 부여하려면 아래 "4. Gemini 웹에 Custom Connector 등록"에서 앱이 생성된 뒤 해당 앱에 필요한 사용자 권한만 부여하고 연결을 재시도한다. third-party 기본 권한을 사용하면 다른 third-party 앱에도 적용된다.
4. Auth0에서 본인 계정의 `sub` 값(예: `auth0|...` 또는 `google-oauth2|...`)을 확인해 `MCP_OAUTH_ALLOWED_SUBJECTS`에 넣는다. `MCP_OAUTH_REQUIRED_SCOPES`를 설정한다면 해당 권한이 API와 client grant에 포함되어야 한다.

고정 client를 쓰는 경우 DCR을 켤 필요가 없다. IdP에 [Gemini가 제공하는 redirect URI](https://developers.google.com/connected-apps/mcp/oauth)를 정확히 등록하고 Gemini에서 커넥터를 추가할 때 해당 client의 자격 증명을 입력한다.

#### Cloudflare Access를 쓰는 경우

Cloudflare Tunnel을 쓴다면 [Access Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)(beta)로 로그인까지 맡길 수 있다. 이 경우 Auth0 설정은 필요 없다.

1. Zero Trust에서 `mcp.example.com` 전체를 보호하는 self-hosted 앱을 만들고, 본인 이메일만 허용하는 Allow policy를 붙인다. DNS와 tunnel보다 앱을 먼저 만들어야 보호되지 않은 주소가 공개되지 않는다.
2. 앱의 **Advanced settings**에서 **Managed OAuth**를 켜고, **Allowed redirect URIs**에 [Gemini의 redirect URI](https://developers.google.com/connected-apps/mcp/oauth) 패턴 6개를 넣는다.
3. tunnel의 hostname 설정에서 [Protect with Access](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#access)를 켜고 같은 앱을 지정한다.
4. 아래 명령의 `MCP_OAUTH_*` 값을 다음으로 바꾼다.

   ```sh
   MCP_OAUTH_ISSUER=https://<team>.cloudflareaccess.com
   MCP_OAUTH_TOKEN_SOURCE=cloudflare-access
   MCP_OAUTH_AUDIENCE=<Access 앱의 AUD tag>
   MCP_OAUTH_ALLOWED_SUBJECTS='<본인의 Access sub>'
   ```

`sub`를 모르면 임시 값으로 서버를 띄우고 한 번 로그인한다. 서명 검증을 통과한 요청이 `403`으로 거부되면서 audit에 `subject`가 남는다. 본인이 로그인한 기록인지 확인하고 그 값으로 바꿔 다시 시작한다.

Access가 hostname 전체를 보호하므로 외부에서 `/healthz`를 호출하면 `401`이 정상이다. discovery 응답은 Access가 대신 보낸다.

### 2. 설정 검증 (`--http --check`)

```sh
env \
  WORKSPACE_ROOT=<project> \
  WORKSPACE_AUDIT_LOG=<audit-dir>/audit.jsonl \
  MCP_HTTP_PUBLIC_URL=https://mcp.example.com/mcp \
  MCP_OAUTH_ISSUER=https://<your-tenant>.us.auth0.com/ \
  MCP_OAUTH_ALLOWED_SUBJECTS='<your-sub>' \
  $(mise which node) <entry> --http --check
```

- `--http --check`는 IdP로 네트워크 호출을 하지 않고 URL 문법·필수 설정·audit 쓰기 권한을 오프라인으로 검증한다.
- `MCP_OAUTH_ISSUER`의 trailing slash 유무는 IdP가 발급하는 JWT `iss`와 정확히 일치해야 한다(Auth0는 끝에 `/`가 붙는다).
- 기본 mode는 `read-only`다. 확인 없는 쓰기를 허용할 수 있는 workspace만 `WORKSPACE_MODE=read-write`를 켠다([`security.md`](security.md#prompt-injection과-client-승인)).

### 3. 로컬 HTTP 서버와 Cloudflare Tunnel 실행

서버는 기본 `127.0.0.1:3000` loopback에 바인딩한다.

```sh
env \
  WORKSPACE_ROOT=<project> \
  WORKSPACE_AUDIT_LOG=<audit-dir>/audit.jsonl \
  MCP_HTTP_PUBLIC_URL=https://mcp.example.com/mcp \
  MCP_OAUTH_ISSUER=https://<your-tenant>.us.auth0.com/ \
  MCP_OAUTH_ALLOWED_SUBJECTS='<your-sub>' \
  $(mise which node) <entry> --http
```

다른 터미널(또는 systemd/launchd 서비스)에서 `cloudflared`로 `https://mcp.example.com`을 `http://127.0.0.1:3000`으로 연결한다.

```sh
cloudflared tunnel run <tunnel-name>
```

연결 뒤 외부에서 discovery와 health를 확인한다:

```sh
curl -fsS https://mcp.example.com/healthz
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

### 4. Gemini 웹에 Custom Connector 등록

1. https://gemini.google.com/customize/connectors 로 이동한다.
2. **+ Custom**을 선택하고 MCP Server URL에 `https://mcp.example.com/mcp`를 입력한다.
3. **Next**를 눌러 Auth0 로그인 화면에서 본인 계정으로 로그인한다(고정 client를 쓰는 IdP라면 **Additional settings**에 `Client ID`·`Client secret` 입력).
4. 노출된 Actions(tool 목록)를 확인하고 **Connect**를 선택한다.
5. 채팅에서 "workspace 정보를 보여줘"로 `get_workspace_info`가 동작하는지 확인하고, `<audit-dir>/audit.jsonl`에 본인 `subject`와 `client_id`가 기록되는지 확인한다.

- 로컬 브라우저의 MCP Inspector로 HTTP 엔드포인트를 테스트하려면 `MCP_HTTP_ALLOWED_ORIGINS=localhost,127.0.0.1`을 추가한다.

## 다른 MCP client에서 쓰기

이 서버는 stdio MCP 서버라서, stdio server를 child process로 띄우는 client(Claude Code, Claude Desktop 등)에서는 tunnel 없이 1~2절의 entry를 그대로 쓴다. 서버 코드와 보안 모델은 ChatGPT 경로와 같다(implementation notes M83). client 설정에는 command, 인자, 환경 변수를 넣는다. 형식은 client 문서를 따르고, 많은 client가 아래 모양을 쓴다.

```json
{
  "mcpServers": {
    "private-workspace": {
      "command": "<node>",
      "args": ["<entry>"],
      "env": {
        "WORKSPACE_ROOT": "<project>",
        "WORKSPACE_AUDIT_LOG": "<audit-dir>/audit.jsonl"
      }
    }
  }
}
```

- `<node>`와 `<entry>`는 절대 경로다(`$(mise which node)`, `<install-dir>/current/index.mjs`). 등록하기 전에 같은 env로 `--check`를 돌린다(2절).
- **기본은 read-only다.** `WORKSPACE_MODE=read-write`는 그 client가 `write_file`·`edit_file`·`multi_edit_file` 호출 전에 사용자 확인을 받는 것을 확인한 뒤에만 켠다. 서버는 tool annotations(`destructiveHint`)로만 알리고 client마다 처리가 다르다. 확인 없이 tool을 자동 실행하는 설정이나 client에서는 read-only로 둔다([`security.md`](security.md#prompt-injection과-client-승인)).
- `WORKSPACE_AUDIT_LOG`를 workspace 밖 파일로 지정한다. 지정하지 않으면 audit이 서버 stderr로 가는데, client가 stderr를 어디에 남기는지는 client마다 다르다.
- client마다 서버 process를 따로 띄우므로 protocol era가 섞이지 않는다. 서버는 2025-era와 `2026-07-28` 양쪽을 받는다(implementation notes M82). 같은 workspace를 여러 client가 쓰면 process 사이에는 revision 검사만 동작하고 lock은 process 안에서만 동작한다.
- **원격 머신의 workspace**: stdio client라면 command를 `ssh <host> env WORKSPACE_ROOT=<project> <node> <entry>`처럼 두면 서버는 원격에서 stdio로 돌고 listener가 없다. 원격 shell의 startup 파일(`.zshenv`, `BASH_ENV`)이 stdout에 무엇이든 쓰면 MCP stream이 깨지므로, 먼저 `ssh <host> true | wc -c`가 `0`인지 확인한다. HTTPS 기반 원격 MCP client(Gemini 웹 등)가 필요하면 위 [Gemini 웹 Custom Connector 연결](#gemini-웹-custom-connector-연결-streamable-http)의 `--http` 모드(외부 IdP OAuth Resource Server 필수, ADR-009)를 사용한다.

## 업그레이드와 rollback

connector는 daemon이 아니라 `tunnel_id`에 묶인다. daemon을 다시 띄우거나 머신을 재부팅해도 connector를 다시 만들 필요가 없다.

1. [1. 설치](#1-설치)와 같은 방법으로 새 버전을 받아 `current`를 바꾼다(source checkout이면 `pnpm install:local`). profile은 고치지 않는다.
2. profile의 `--mcp-command`와 같은 env로 `$(mise which node) "$DIR/current/index.mjs" --check`가 통과하는지 확인하고 daemon을 다시 띄운다([서비스로 실행](#서비스로-실행)했다면 재시작 명령 하나다). 내부 동작만 바뀌었으면 여기까지다.
3. tool 목록, description, schema가 바뀌었으면 https://chatgpt.com/plugins 에서 connection을 열고 Refresh를 누른다.
4. 새 대화를 시작한다. 기존 대화에는 이전 tool 목록이 남을 수 있다.

rollback은 `current`를 이전 버전으로 되돌리면 된다.

## 여러 repo와 여러 머신

- **한 tunnel에 instance 하나**: tunnel ID 하나에는 `tunnel-client` instance 하나만 실행한다. stdio child가 instance마다 따로 뜨기 때문이다.
- **한 머신의 repo 여러 개**: tunnel 하나로 노출한다. `--mcp-command`의 `WORKSPACE_ROOT=<project>`를 `WORKSPACE_ROOTS=api=<repo-a>,web=<repo-b>`로 바꾸면 child 하나가 모든 repo를 다루고 model은 tool 인자 `workspace`로 repo를 고른다(ADR-008). repo를 더하거나 빼면 tool schema가 바뀌므로 daemon을 다시 띄우고 connector를 Refresh한다. 이 tunnel을 쓸 수 있는 사용자는 모든 repo에 접근한다.
- **repo마다 다른 mode**: `WORKSPACE_MODE=read-write` 대신 `WORKSPACE_READ_WRITE=api`처럼 이름을 나열한다. 나머지 repo는 read-only이고 `write_file`·`edit_file`·`multi_edit_file` description에 쓰기 가능한 이름이 적힌다. `WORKSPACE_READ_WRITE`는 `WORKSPACE_MODE`와 함께 쓸 수 없으므로 `WORKSPACE_MODE=read-write`는 지운다.
- **tunnel을 나눌 때**: tunnel, profile, daemon, connector는 접근할 사람이나 용도가 달라야 할 때, 또는 read/write limit·timeout·추가 deny pattern처럼 서버 전체에 걸리는 설정이 repo마다 달라야 할 때만 따로 둔다. profile마다 `health.listen_addr` port(`47801`, `47802`, …)와 `WORKSPACE_AUDIT_LOG` 파일을 다르게 하고, 실행 명령의 `--profile`만 바꾼다. `tunnel-client`의 channel별 command(`--mcp.command channel=...`)는 OpenAI 쪽에서 channel을 고를 수단이 없어 쓰지 않는다.
- **공통 상위 directory는 root로 쓰지 않는다**: 다른 repo까지 노출되고, root 밖을 가리키는 symlink는 `PATH_OUTSIDE_WORKSPACE`로 거부된다.
- **여러 머신**: 머신마다 tunnel과 connector를 따로 만든다. 같은 tunnel을 여러 머신에서 쓰려면 한 번에 한 머신에서만 daemon을 띄운다. 이때 connector는 그대로 쓸 수 있지만, 연결되는 workspace는 그 머신 profile의 `WORKSPACE_ROOT`(또는 `WORKSPACE_ROOTS`)다.

## container로 격리하기

OS 권한 경계(ADR-001 §11)가 필요하면 child를 container로 띄운다. container에는 workspace와 audit log directory만 mount되므로 PathGuard에 결함이 있어도 host의 다른 파일에 닿지 않는다. `-i`는 필수이고 `-t`는 쓰지 않는다(stdout이 MCP channel).

```sh
--mcp-command "env -u CONTROL_PLANE_API_KEY -u OPENAI_API_KEY docker run -i --rm --network none --read-only -u 12345:12345 \
  -v <repo>:/app:ro -v <project>:/workspace -v <audit-dir>:/logs \
  -e WORKSPACE_ROOT=/workspace -e WORKSPACE_MODE=read-write -e WORKSPACE_AUDIT_LOG=/logs/audit.jsonl \
  node:26-bookworm node /app/dist/index.js"
```

- `<repo>`는 `pnpm install`과 `pnpm build`를 마친 이 repo다.
- Linux host에서는 `-u`로 준 uid가 `<project>`의 파일을 읽고 쓸 수 있어야 하고, 새 파일은 그 uid 소유로 생긴다(Docker Desktop for Mac은 host 사용자로 매핑한다).
- `WORKSPACE_ROOTS`를 쓰면 repo마다 `-v <repo-a>:/workspaces/api`처럼 mount하고 `-e WORKSPACE_ROOTS=api=/workspaces/api,web=/workspaces/web`을 준다.
- `tunnel-client`가 끝나면(SIGKILL 포함) `docker run`의 stdin이 닫혀 서버가 종료되고 `--rm` container도 지워진다. `docker ps -a`에 남은 container가 없는지로 확인한다.

## 문제 해결

| 증상 | 원인과 해결 |
|------|------------|
| connector 생성 시 "does not implement OAuth" | 인증을 **인증 없음**으로 고른다 |
| 서버 업그레이드 뒤에도 옛 tool 목록이 보임 | connector Refresh 후 새 대화를 시작한다 |
| 한동안 되다가 ChatGPT 요청이 모두 실패 | MCP SDK `serveStdio`는 stdio connection을 **첫 요청의 protocol era**로 pin한다. OpenAI hosted 경로는 `2026-07-28`(modern)로 요청하는 것을 관측했다. 같은 `tunnel-client`에 2025-era(legacy) client를 먼저 붙이면 이후 OpenAI 요청이 실패하므로 `tunnel-client`를 재시작한다(implementation notes M78, M82) |
| 다른 profile의 tunnel로 연결됨 | `CONTROL_PLANE_TUNNEL_ID`가 export되어 profile의 `tunnel_id`를 덮어쓰고 있다. unset한다 |
| 이름이 평범한 파일(`backup.json` 등)이 `PATH_BLOCKED` | 내용에 API key나 private key 형식 값이 있어 내용 검사(ADR-010)에 걸렸다. audit의 `error_detail`이 `content:<pattern id>`다. secret이면 파일을 workspace 밖으로 옮긴다. 문서의 예제 값 같은 오탐이면 `WORKSPACE_CONTENT_SCAN=off`로 끌 수 있지만 서버 전체에서 꺼진다 |
| startup이 exit 1로 끝남 | stderr의 이유를 본다. `--check`로 같은 검증을 반복할 수 있다 |
