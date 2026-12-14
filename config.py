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
    SECRET_KEY = os.environ.get("SECRET_KEY", "hospital-rio-grande-chave-dev")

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

    # Acessos iniciais por andar (camada transitória até a integração completa
    # de perfis via API Central). Só é ativado quando ENFERMAGEM_7OANDAR_SENHA
    # está explicitamente definida no ambiente — evita senha fraca em produção.
    _SENHA_7OANDAR = (os.environ.get("ENFERMAGEM_7OANDAR_SENHA") or "").strip()
    ENFERMAGEM_USUARIOS_SETOR = (
        [
            {
                "usuario": os.environ.get("ENFERMAGEM_7OANDAR_USUARIO", "7oandar@hospitalriogrande.com.br"),
                "senha": _SENHA_7OANDAR,
                "andares_permitidos": ["7º ANDAR — LEITOS"],
                "pode_configurar": False,
            },
        ]
        if _SENHA_7OANDAR
        else []
    )
