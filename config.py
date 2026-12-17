# -*- coding: utf-8 -*-
import os

BASE_DIR = os.path.abspath(os.path.dirname(__file__))


def _carregar_dotenv():
    """Carrega variáveis do arquivo .env local (se existir) sem sobrescrever
    variáveis já definidas no ambiente (Docker/K8s/shell têm prioridade)."""
    caminho = os.path.join(BASE_DIR, ".env")
    if not os.path.isfile(caminho):
        return
    with open(caminho, encoding="utf-8") as arq:
        for linha in arq:
            linha = linha.strip()
            if not linha or linha.startswith("#") or "=" not in linha:
                continue
            chave, valor = linha.split("=", 1)
            chave = chave.strip()
            valor = valor.strip()
            if valor and valor[0] in ('"', "'") and valor[-1] == valor[0]:
                valor = valor[1:-1]
            elif " #" in valor:
                valor = valor.split(" #", 1)[0].strip()
            if chave:
                os.environ.setdefault(chave, valor)


_carregar_dotenv()


def _env_bool(nome, padrao=False):
    valor = os.environ.get(nome)
    if valor is None:
        return padrao
    return valor.strip().lower() in ("1", "true", "sim", "yes", "on")


class Config:
    SECRET_KEY_PADRAO_DEV = "hospital-rio-grande-chave-dev"
    SECRET_KEY = os.environ.get("SECRET_KEY", SECRET_KEY_PADRAO_DEV)

    # Número de proxies reversos confiáveis à frente da aplicação (ex.: 1 no
    # Ingress NGINX do EKS ou Render). Ativa ProxyFix para IP real e HTTPS.
    TRUST_PROXY_COUNT = int(os.environ.get("TRUST_PROXY_COUNT", "0"))

    # Limites do barramento SSE (evita esgotamento de conexões do worker)
    SSE_MAX_POR_IP = int(os.environ.get("SSE_MAX_POR_IP", "60"))
    SSE_MAX_GLOBAL = int(os.environ.get("SSE_MAX_GLOBAL", "350"))

    PGHOST = os.environ.get("PGHOST", "localhost")
    PGPORT = int(os.environ.get("PGPORT", "5432"))
    PGUSER = os.environ.get("PGUSER", "postgres")
    PGPASSWORD = os.environ.get("PGPASSWORD")
    PGDATABASE = os.environ.get("PGDATABASE", "central_chamados")

    TIMEZONE = "America/Fortaleza"

    DEBUG = _env_bool("FLASK_DEBUG", False)

    SESSION_COOKIE_HTTPONLY = True
    SESSION_COOKIE_SAMESITE = "Lax"
    SESSION_COOKIE_SECURE = _env_bool("SESSION_COOKIE_SECURE", False)

    MAX_CONTENT_LENGTH = 256 * 1024

    DADOS_DEMO = _env_bool("DADOS_DEMO", False)

    # Notificações Web Push (VAPID — RFC 8292). Gere as chaves com `python push_service.py`.
    VAPID_PUBLIC_KEY = os.environ.get("VAPID_PUBLIC_KEY", "").strip()
    VAPID_PRIVATE_KEY = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
    VAPID_SUBJECT = os.environ.get("VAPID_SUBJECT", "mailto:ti@hospitalriogrande.com.br").strip()

    # Integração com a API Central de Serviços (POST {AUTH_API_URL}/api/auth/login).
    # Quando AUTH_API_URL estiver vazia, apenas as contas locais são utilizadas.
    AUTH_API_URL = os.environ.get("AUTH_API_URL", "").strip().rstrip("/")
    AUTH_API_HOST = os.environ.get("AUTH_API_HOST", "").strip()
    AUTH_API_DEVICE_NAME = os.environ.get("AUTH_API_DEVICE_NAME", "central-de-chamados").strip() or "central-de-chamados"
    AUTH_API_TIMEOUT = float(os.environ.get("AUTH_API_TIMEOUT", "10"))
    AUTH_API_VERIFY_SSL = _env_bool("AUTH_API_VERIFY_SSL", True)
    AUTH_API_ALLOW_LOCAL_FALLBACK = _env_bool("AUTH_API_ALLOW_LOCAL_FALLBACK", True)

    HOTELARIA_USUARIO_TESTE = os.environ.get("HOTELARIA_USUARIO", "Admin")
    HOTELARIA_SENHA_TESTE = os.environ.get("HOTELARIA_SENHA", "12345")

    ENFERMAGEM_USUARIO_TESTE = os.environ.get("ENFERMAGEM_USUARIO", "Enfermagem")
    ENFERMAGEM_SENHA_TESTE = os.environ.get("ENFERMAGEM_SENHA", "12345")

    # -----------------------------------------------------------------
    # Usuários padrão por andar / unidade (1 para cada unidade de andares.py).
    # - `MAPA_ANDARES_POR_USUARIO` é sempre populado para aplicar a restrição
    #   de visualização tanto em contas locais quanto em usuários autenticados
    #   via API Central.
    # - As contas locais só ficam ativas quando `ENFERMAGEM_SETORES_SENHA` ou
    #   a variável individual `ENFERMAGEM_<SETOR>_SENHA` estiver definida no
    #   ambiente (evita senha padrão fraca em produção).
    # -----------------------------------------------------------------
    _DEFINICOES_SETORES = (
        ("1OANDAR_ONCOLOGIA", "1oandar.oncologia@hospitalriogrande.com.br", "1º ANDAR — ONCOLOGIA"),
        ("1OANDAR_MATERNO", "1oandar.materno@hospitalriogrande.com.br", "1º ANDAR — MATERNO INFANTIL"),
        ("TMO", "tmo@hospitalriogrande.com.br", "TMO — LEITOS"),
        ("3OANDAR_MATERNO", "3oandar.materno@hospitalriogrande.com.br", "3º ANDAR — MATERNO INFANTIL"),
        ("3OANDAR", "3oandar@hospitalriogrande.com.br", "3º ANDAR — LEITOS"),
        ("UTI7", "uti7@hospitalriogrande.com.br", "UTI 7 — CIRÚRGICA"),
        ("4OANDAR", "4oandar@hospitalriogrande.com.br", "4º ANDAR"),
        ("5OANDAR", "5oandar@hospitalriogrande.com.br", "5º ANDAR — LEITOS"),
        ("7OANDAR", "7oandar@hospitalriogrande.com.br", "7º ANDAR — LEITOS"),
    )

    _SENHA_SETORES_COMUM = (os.environ.get("ENFERMAGEM_SETORES_SENHA") or "").strip()

    MAPA_ANDARES_POR_USUARIO = {}
    ENFERMAGEM_USUARIOS_SETOR = []
    for _slug, _email_padrao, _andar_chave in _DEFINICOES_SETORES:
        _usuario_setor = (os.environ.get(f"ENFERMAGEM_{_slug}_USUARIO") or _email_padrao).strip()
        MAPA_ANDARES_POR_USUARIO[_usuario_setor.lower()] = [_andar_chave]
        _senha_setor = (os.environ.get(f"ENFERMAGEM_{_slug}_SENHA") or _SENHA_SETORES_COMUM).strip()
        if _senha_setor:
            ENFERMAGEM_USUARIOS_SETOR.append({
                "usuario": _usuario_setor,
                "senha": _senha_setor,
                "andares_permitidos": [_andar_chave],
                "pode_configurar": False,
            })
