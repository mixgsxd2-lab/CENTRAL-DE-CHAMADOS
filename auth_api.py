# -*- coding: utf-8 -*-
"""Cliente HTTP para autenticação via API Central de Serviços (Laravel Sanctum).

Implementa o contrato:
  - POST {AUTH_API_URL}/api/auth/login

Observações de segurança do contrato:
  - O token Sanctum nunca é registrado em logs e não deve ser gravado em
    cookies de sessão no navegador.
  - O logout local NÃO chama POST /api/auth/logout, pois o endpoint atual da
    API revoga todos os tokens do usuário (encerrando sessões em outros apps).
"""
import json
import logging
import ssl
import urllib.error
import urllib.request
from dataclasses import dataclass

from flask import current_app

logger = logging.getLogger(__name__)

MAX_IDENTIFICADOR = 255
MAX_DEVICE_NAME = 255


@dataclass
class ResultadoAuthAPI:
    ok: bool
    status_http: int | None
    dados: dict | None = None
    erro: str | None = None
    categoria: str = "credenciais"  # "credenciais" | "aviso" | "indisponivel"


def api_configurada(cfg=None):
    cfg = cfg or current_app.config
    return bool((cfg.get("AUTH_API_URL") or "").strip())


def _contexto_ssl(cfg):
    if cfg.get("AUTH_API_VERIFY_SSL", True):
        return None
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _extrair_json(raw_bytes):
    if not raw_bytes:
        return {}
    try:
        return json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {}


def _nome_exibicao(user_obj, fallback):
    if not isinstance(user_obj, dict):
        return fallback
    partes = [
        (user_obj.get("name") or "").strip(),
        (user_obj.get("surname") or "").strip(),
    ]
    completo = " ".join(p for p in partes if p).strip()
    return completo or fallback


def autenticar_via_api(identificador, senha, cfg=None):
    """Autentica um usuário na API Central via POST /api/auth/login.

    Identificadores contendo '@' são enviados no campo `email`; demais
    identificadores são enviados no campo `usuario`.
    """
    cfg = cfg or current_app.config
    base_url = (cfg.get("AUTH_API_URL") or "").strip().rstrip("/")
    if not base_url:
        return ResultadoAuthAPI(
            ok=False, status_http=None,
            erro="API de autenticação não configurada.",
            categoria="indisponivel",
        )

    identificador = (identificador or "").strip()
    senha = (senha or "").strip()
    if not identificador or not senha:
        return ResultadoAuthAPI(
            ok=False, status_http=422,
            erro="Informe usuário/e-mail e senha.",
            categoria="credenciais",
        )
    if len(identificador) > MAX_IDENTIFICADOR:
        return ResultadoAuthAPI(
            ok=False, status_http=422,
            erro="Usuário ou e-mail muito longo.",
            categoria="credenciais",
        )

    device_name = (cfg.get("AUTH_API_DEVICE_NAME") or "central-de-chamados").strip()[:MAX_DEVICE_NAME]
    campo_id = "email" if "@" in identificador else "usuario"
    corpo = {
        campo_id: identificador,
        "password": senha,
        "device_name": device_name,
    }

    url = f"{base_url}/api/auth/login"
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": f"CentralDeChamados/{device_name}",
    }
    if cfg.get("AUTH_API_HOST"):
        headers["Host"] = cfg["AUTH_API_HOST"]
    req = urllib.request.Request(
        url,
        data=json.dumps(corpo).encode("utf-8"),
        headers=headers,
        method="POST",
    )

    timeout = float(cfg.get("AUTH_API_TIMEOUT", 10))
    ssl_ctx = _contexto_ssl(cfg)

    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ssl_ctx) as resp:
            status = resp.status
            payload = _extrair_json(resp.read())
    except urllib.error.HTTPError as exc:
        status = exc.code
        payload = _extrair_json(exc.read())
        mensagem_api = (payload.get("message") or "").strip()

        if status in (400, 401, 404, 422):
            return ResultadoAuthAPI(
                ok=False,
                status_http=status,
                erro="Usuário ou senha inválidos.",
                categoria="credenciais",
            )
        if status == 403:
            if payload:
                return ResultadoAuthAPI(
                    ok=False,
                    status_http=403,
                    erro=mensagem_api or "Usuário inativo ou sem permissão. Entre em contato com o suporte.",
                    categoria="aviso",
                )
            logger.warning("API Central retornou HTTP 403 sem corpo JSON no login (possível bloqueio de proxy/WAF).")
            return ResultadoAuthAPI(
                ok=False,
                status_http=403,
                erro="Serviço de autenticação temporariamente indisponível. Tente novamente em instantes.",
                categoria="indisponivel",
            )
        if status == 429:
            return ResultadoAuthAPI(
                ok=False,
                status_http=429,
                erro="Muitas tentativas de login. Aguarde um momento e tente novamente.",
                categoria="aviso",
            )

        logger.warning("API Central retornou HTTP %s no login (mensagem=%r).", status, mensagem_api[:120])
        return ResultadoAuthAPI(
            ok=False,
            status_http=status,
            erro="Serviço de autenticação temporariamente indisponível. Tente novamente em instantes.",
            categoria="indisponivel",
        )
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        motivo = getattr(exc, "reason", None) or str(exc)
        logger.warning("Falha de comunicação com a API Central (%s): %s (%s)", url, type(exc).__name__, motivo)
        return ResultadoAuthAPI(
            ok=False,
            status_http=None,
            erro="Serviço de autenticação temporariamente indisponível. Tente novamente em instantes.",
            categoria="indisponivel",
        )

    dados = payload.get("data") if isinstance(payload, dict) else None
    if status != 200 or not isinstance(dados, dict) or not dados.get("token"):
        if isinstance(payload, dict) and payload.get("success") is False:
            return ResultadoAuthAPI(
                ok=False,
                status_http=status,
                erro="Usuário ou senha inválidos.",
                categoria="credenciais",
            )
        logger.warning("Resposta inesperada da API Central no login (HTTP %s).", status)
        return ResultadoAuthAPI(
            ok=False,
            status_http=status,
            erro="Serviço de autenticação temporariamente indisponível. Tente novamente em instantes.",
            categoria="indisponivel",
        )

    user_obj = dados.get("user") if isinstance(dados.get("user"), dict) else {}
    roles = list(dados.get("roles") or [])
    permissions = list(dados.get("permissions") or [])
    maintenance = dados.get("maintenance") if isinstance(dados.get("maintenance"), dict) else {}

    return ResultadoAuthAPI(
        ok=True,
        status_http=200,
        dados={
            "id": user_obj.get("id"),
            "usuario": _nome_exibicao(user_obj, identificador),
            "identificador": identificador,
            "roles": roles,
            "permissions": permissions,
            "maintenance": maintenance,
            # O token é devolvido apenas para uso em memória pelo chamador
            # (ex.: testes ou chamada imediata a /api/auth/me), nunca para
            # persistência em cookie nem para log.
            "token": dados.get("token"),
        },
    )


def destino_seguro_pos_login(proximo, padrao):
    """Valida o parâmetro `?proximo=` contra Open Redirect (CWE-601).

    Aceita apenas caminhos relativos internos começando com uma única `/`
    (rejeita URLs externas como `https://...`, `//evil.com`, barras invertidas
    ou caracteres de controle).
    """
    valor = (proximo or "").strip()
    if (
        not valor
        or not valor.startswith("/")
        or valor.startswith("//")
        or "\\" in valor
        or "\r" in valor
        or "\n" in valor
    ):
        return padrao
    return valor


_PREFIXOS_CARGO = frozenset({
    "enf", "enfa", "enfª", "tec", "téc", "aux", "dr", "dra", "sr", "sra",
})


def formatar_profissional(nome):
    """Formata o nome do profissional responsável para equipe e paciente.

    Para o paciente, adota o critério Primeiro nome + inicial do sobrenome
    (ex.: "Maria Clara Silva" -> "Maria S.", "Téc. Ana Paula" -> "Ana P."),
    preservando acolhimento e privacidade do colaborador.
    """
    nome_limpo = (nome or "").strip()
    if not nome_limpo:
        return {"nome": None, "paciente": None, "iniciais": None}

    base = nome_limpo.split("@", 1)[0] if "@" in nome_limpo else nome_limpo
    palavras = [p for p in base.replace(".", " ").replace("_", " ").split() if p]
    while len(palavras) >= 2 and palavras[0].lower() in _PREFIXOS_CARGO:
        palavras.pop(0)

    if len(palavras) >= 2:
        primeiro = palavras[0]
        inicial_sobrenome = palavras[-1][0].upper()
        paciente = f"{primeiro} {inicial_sobrenome}."
        iniciais = (primeiro[0] + inicial_sobrenome).upper()
    elif palavras:
        paciente = palavras[0]
        iniciais = palavras[0][:2].upper()
    else:
        paciente = "Equipe"
        iniciais = "EQ"

    return {
        "nome": nome_limpo,
        "paciente": paciente,
        "iniciais": iniciais,
    }


def resumo_usuario_header(nome, origem="local", pode_configurar=False, andares_restritos=None):
    """Monta dados padronizados para o identificador de usuário no Header."""
    nome_limpo = (nome or "").strip() or "Usuário"
    base_nome = nome_limpo.split("@", 1)[0] if "@" in nome_limpo else nome_limpo
    palavras = [p for p in base_nome.replace(".", " ").replace("_", " ").split() if p]

    if len(palavras) >= 2:
        iniciais = (palavras[0][0] + palavras[-1][0]).upper()
        nome_curto = f"{palavras[0]} {palavras[-1]}"
    elif palavras:
        iniciais = palavras[0][:2].upper()
        nome_curto = palavras[0]
    else:
        iniciais = "US"
        nome_curto = nome_limpo

    if len(nome_curto) > 22:
        nome_curto = nome_curto[:21].rstrip() + "…"

    if andares_restritos:
        subtitulo = " · ".join(andares_restritos)
    elif origem == "api_central":
        subtitulo = "Central de Serviços"
    elif pode_configurar:
        subtitulo = "Administrador"
    else:
        subtitulo = "Equipe"

    return {
        "nome": nome_limpo,
        "nome_curto": nome_curto,
        "iniciais": iniciais,
        "subtitulo": subtitulo,
        "origem": origem,
    }
