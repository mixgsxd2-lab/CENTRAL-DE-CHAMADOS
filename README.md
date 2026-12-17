# Hospital Rio Grande — Central de Chamados

Sistema de chamados de enfermagem, focado em atendimento de pacientes
internados, com encaminhamento automático para a Central de Hotelaria
quando a solicitação não é de natureza clínica.

O projeto hospeda **dois sistemas independentes em um único processo
Flask**:

| Sistema | Blueprints | Prefixo de URL | Propósito |
|---|---|---|---|
| **Central de Chamados (Enfermagem)** | `enfermagem_pages`, `enfermagem_api` | `/enfermagem`, `/api/enfermagem` | Fluxo unificado do paciente via QR Code do leito; chamados clínicos (Urgência, Dor, Soro, Falar com Enfermagem), gestão de leitos e QR Codes |
| **Central de Hotelaria** | `hotelaria_pages`, `hotelaria_api` | `/hotelaria`, `/hotelaria/api` | Solicitações não clínicas: acomodação (Hotelaria), nutrição, lavanderia, manutenção e higienização |
| **Portal** | `portal` | `/` | Tela inicial administrativa com as 2 entradas (Admin Enfermagem / Admin Hotelaria) e instalação como PWA |

Eles compartilham o processo, o catálogo unificado de andares/leitos
(`andares.py`) e o banco de dados PostgreSQL — cada um mantém suas
próprias tabelas, rotas e telas administrativas. A ponte no fluxo do
paciente ocorre quando ele escolhe **Hotelaria** na tela inicial do
leito (mapeada internamente na categoria `"Outros"` da Enfermagem), que
cria o chamado diretamente na Hotelaria com `origem="enfermagem"`.

## Como executar

```bash
pip install -r requirements.txt
cp .env.example .env   # ajuste host/usuário/senha do seu PostgreSQL
python app.py
```

É preciso ter um PostgreSQL acessível antes de iniciar a aplicação. A
conexão é configurada pelas variáveis `PGHOST`, `PGPORT`, `PGUSER`,
`PGPASSWORD` e `PGDATABASE`. Para desenvolvimento local,
`docker compose up --build` inicia um PostgreSQL 16 junto com a
aplicação em `http://localhost:8005`. O banco indicado por `PGDATABASE`
precisa existir; na primeira execução, `db.py` cria as tabelas e
índices automaticamente (ou use `CRIAR_BANCO_CENTRAL_CHAMADOS.sql` via
`psql` para provisionamento inicial). Em uma instalação nova, as tabelas
começam vazias (exceto se `DADOS_DEMO=1` estiver ativado).

Para produção no EKS, consulte [DEPLOY_EKS.md](DEPLOY_EKS.md).

## Arquitetura técnica

- **Flask puro + psycopg2 (com pool) — sem ORM.** Não há
  Flask-SQLAlchemy nem Flask-SocketIO. As consultas são SQL escrito à
  mão com `%s`, executadas sobre `ThreadedConnectionPool` (`db.py`, com
  `psycogreen.gevent.patch_psycopg()` sob Gunicorn `gevent`).
- **Tempo real via Server-Sent Events (SSE) com `gevent` (`realtime.py`).**
  Em vez de polling constante, as centrais, dashboards e telas de
  acompanhamento mantêm uma conexão `EventSource` silenciosa e só
  reconsultam os dados quando ocorre um evento relevante (criação,
  assumir, finalizar, avaliação, mensagem ou expiração de acesso), com
  fallback automático de 30s caso o stream caia. Em produção, o
  Gunicorn roda com 1 worker `gevent` (`--worker-connections 500`),
  mantendo o barramento SSE, o rate-limiter e a tarefa em segundo plano
  da Hotelaria no mesmo processo.
- **Camada fina de modelo.** `enfermagem/models.py` define
  `ChamadoEnfermagem`, um wrapper leve sobre linhas do `RealDictCursor`
  com conversão de timestamps e cálculo de tempo mínimo de atendimento.
- **Fuso horário único e confiável:** todo carimbo de tempo usa
  `America/Fortaleza` (`timeutils.agora()`), nunca o relógio do
  dispositivo do paciente/admin.
- **PWA e ativos locais:** manifesto (`/manifest.webmanifest`), Service
  Worker mínimo (`/sw.js`) e fonte `Manrope` servida localmente
  (`static/fonts/manrope-latin-variable.woff2`), sem dependência de
  CDNs externas.

## Acesso do paciente via QR Code

O paciente acessa o sistema exclusivamente escaneando o **QR Code
afixado no leito** (`/enfermagem/?acesso=<token>&andar=...&leito=...`),
gerado sob demanda em `/enfermagem/configuracoes`:

- Ao escanear, o navegador recebe sessão vinculada àquele `andar` e
  `leito` válida até a **próxima meia-noite** (horário de Fortaleza) e é
  redirecionado para `/enfermagem/` sem expor o token na URL.
- A equipe administrativa pode **ativar/desativar leitos** e **expirar
  o acesso** de um leito específico ou de todos a qualquer momento; o
  dispositivo do paciente detecta a expiração automaticamente via SSE.
- Cada leito pode manter **no máximo 1 chamado ativo por área**
  (Enfermagem e Hotelaria simultaneamente) e precisa **avaliar** o
  último chamado finalizado da área (sinalizado na tela inicial) antes
  de abrir um novo na mesma área.
- O antigo endereço `/hotelaria/paciente` redireciona para
  `/enfermagem/`; o acompanhamento de solicitações de Hotelaria pelo
  paciente ocorre em `/enfermagem/acompanhar-hotelaria/<id>`.

## Segurança e autenticação

- **Autenticação híbrida (`auth_api.py`, `enfermagem/auth.py`, `hotelaria/auth.py`):**
  suporta contas administrativas locais (`ENFERMAGEM_USUARIO`,
  `HOTELARIA_USUARIO`), 9 contas de setor restritas por andar/unidade
  (ativadas via `ENFERMAGEM_SETORES_SENHA` ou `ENFERMAGEM_<SETOR>_SENHA`)
  e integração com a **API Central de Serviços (Laravel Sanctum)** via
  `AUTH_API_URL` / `AUTH_API_HOST`.
- **Restrição por andar:** usuários mapeados em
  `MAPA_ANDARES_POR_USUARIO` visualizam e operam apenas chamados do seu
  respectivo andar (em Enfermagem e Hotelaria) e não acessam
  Configurações (`pode_configurar = False`).
- **Endurecimento HTTP e sessão (`app.py`, `ratelimit.py`):** proteção
  CSRF em requisições mutáveis e logout via `POST`, CSP com `nonce` por
  requisição e `font-src 'self'`, HSTS quando `SESSION_COOKIE_SECURE=1`,
  validação contra Open Redirect (`?proximo=`), `ProxyFix` configurável
  (`TRUST_PROXY_COUNT`), rate limiting por IP e usuário no login, limite
  de conexões SSE por IP/global, validação de `SECRET_KEY` forte em
  produção e validação de posse do leito nas rotas de acompanhamento e
  avaliação do paciente (ocultando o nome completo do profissional — o
  paciente vê apenas *Primeiro nome + inicial do sobrenome*).

## Concorrência e regras de atendimento

1. **Transições de status atômicas:** "assumir" e "finalizar" usam
   `UPDATE ... WHERE id = %s AND status = %s` com verificação de
   `cursor.rowcount`, respondendo `409 Conflict` em caso de disputa
   simultânea.
2. **Tempo mínimo de atendimento:** após assumir um chamado (Enfermagem
   ou Hotelaria), a finalização só é liberada após **2 minutos**
   (120 segundos), validada no servidor com contagem regressiva na UI.
3. **Profissional responsável e linha do tempo:** tanto Enfermagem quanto
   Hotelaria registram o responsável ao assumir e exibem mini linha do
   tempo (`Aberto → Assumido → Finalizado`) nos modais.

## Algoritmo de prioridade e SLAs

- **Enfermagem (`enfermagem/priority.py`):** cada subopção possui
  gravidade base (0–100) mapeada em 3 faixas:
  - 🔴 **Crítico:** gravidade ≥ 85 ou qualquer chamado da categoria **Dor** (SLA: 10 min)
  - 🟡 **Médio:** gravidade ≥ 40 (SLA: 20 min)
  - 🟢 **Baixo:** abaixo de 40 (SLA: 40 min)
- **Hotelaria (`hotelaria/models.py`):** meta única de espera de **30 min**
  (`META_ESPERA_MIN`).

Os SLAs sinalizam chamados "acima do tempo esperado" nos painéis e
dashboards sem alterar o nível de criticidade clínica.

## Conformidade com LGPD

O paciente nunca é identificado por nome, CPF, prontuário ou qualquer
outro dado pessoal. A única identificação usada em todo o sistema é
**andar + número do leito**.

## Estrutura do banco de dados

Tabelas principais (definidas em `db.py` e `CRIAR_BANCO_CENTRAL_CHAMADOS.sql`):

- **Enfermagem:** `enfermagem_chamados`, `enfermagem_leitos_inativos`,
  `enfermagem_config`, `enfermagem_acesso_leitos`.
- **Hotelaria:** `hotelaria_chamados` (inclui `origem`, `andar` e
  `profissional_responsavel`), `hotelaria_mensagens`,
  `hotelaria_avaliacoes`.
- **Índices:** simples (`status`, `leito`, `criado_em`) e compostos
  (`(andar, status, criado_em)`) em ambas as tabelas de chamados.

## Rotas principais

**Portal e sistema**
- `GET /` — portal administrativo (Enfermagem / Hotelaria) e instalação PWA.
- `GET /healthz` — healthcheck para Docker/Kubernetes.
- `GET /manifest.webmanifest` e `GET /sw.js` — suporte a PWA.

**Central de Enfermagem (`/enfermagem`, `/api/enfermagem`)**
- `GET /enfermagem/` — tela do paciente (liberação via QR Code + escolha Enfermagem/Hotelaria).
- `GET /enfermagem/acompanhar/<id>` e `GET /enfermagem/acompanhar-hotelaria/<id>` — acompanhamento pelo paciente.
- `GET|POST /enfermagem/login` e `POST /enfermagem/logout` — autenticação administrativa.
- `GET /enfermagem/central`, `/enfermagem/dashboard`, `/enfermagem/dashboard/relatorio` (PDF), `/enfermagem/historico`, `/enfermagem/configuracoes` e `/enfermagem/configuracoes/qrcode.svg`.
- `GET /api/enfermagem/paciente/chamados-ativos`, `POST /api/enfermagem/chamados`, `GET /api/enfermagem/chamados`, `GET /api/enfermagem/chamados/<id>`, `POST /api/enfermagem/chamados/<id>/assumir`, `POST /api/enfermagem/chamados/<id>/finalizar`, `POST /api/enfermagem/chamados/<id>/avaliar`.
- `GET /api/enfermagem/tv`, `GET /api/enfermagem/metricas`, `GET /api/enfermagem/opcoes`.
- `GET /api/enfermagem/leitos`, `POST /api/enfermagem/leitos/status`, `GET /api/enfermagem/acesso`, `GET /api/enfermagem/acesso/status`, `GET /api/enfermagem/acesso/leitos`, `POST /api/enfermagem/acesso/expirar`, `POST /api/enfermagem/acesso/expirar-todos`.
- SSE: `GET /api/enfermagem/eventos`, `GET /api/enfermagem/chamados/<id>/eventos`, `GET /api/enfermagem/acesso/eventos`.

**Central de Hotelaria (`/hotelaria`, `/hotelaria/api`)**
- `GET|POST /hotelaria/login`, `POST /hotelaria/logout`, `GET /hotelaria/paciente` (redireciona para `/enfermagem/`).
- `GET /hotelaria/central`, `/hotelaria/dashboard`, `/hotelaria/dashboard/relatorio` (PDF), `/hotelaria/historico`.
- `POST /hotelaria/api/chamados`, `GET /hotelaria/api/chamados/<id>`, `GET /hotelaria/api/chamados/leito/<leito>`, `POST /hotelaria/api/chamados/<id>/mensagens`, `POST /hotelaria/api/chamados/<id>/confirmar`, `POST /hotelaria/api/chamados/<id>/avaliacao`.
- `GET /hotelaria/api/central/resumo`, `GET /hotelaria/api/central/chamados`, `POST /hotelaria/api/central/chamados/<id>/assumir`, `POST /hotelaria/api/central/chamados/<id>/status`, `POST /hotelaria/api/central/chamados/<id>/marcar_lido`, `GET /hotelaria/api/dashboard/resumo`.
- SSE: `GET /hotelaria/api/eventos`, `GET /hotelaria/api/chamados/<id>/eventos`.
