# -*- coding: utf-8 -*-
"""Autenticação e autorização da Central de Hotelaria.

Espelha o modelo de `enfermagem/auth.py`:
  1. Conta administrativa local (`HOTELARIA_USUARIO` / `HOTELARIA_SENHA`,
     acesso irrestrito e `pode_configurar = True`) e contas de setor por andar
     (`ENFERMAGEM_USUARIOS_SETOR`, restritas ao respectivo andar e
     `pode_configurar = False`), quando `AUTH_API_ALLOW_LOCAL_FALLBACK`
     estiver ativo.
  2. API Central de Serviços (`POST {AUTH_API_URL}/api/auth/login`), quando
     `AUTH_API_URL` estiver configurada — aplicando automaticamente o mapeamento
     de restrição por andar (`MAPA_ANDARES_POR_USUARIO`) quando aplicável.

Por padrão, qualquer usuário autenticado pela API Central ou por conta de
setor recebe `pode_configurar = False`.
"""
import hmac
from functools import wraps

from flask import (
    current_app, jsonify, redirect, render_template, request, session, url_for,
)

from andares import ANDARES
from auth_api import api_configurada, autenticar_via_api


def _comparar_seguro(a, b):
    return hmac.compare_digest(str(a or ""), str(b or ""))


def _autenticar_local(usuario_limpo, senha_limpa):
    admin_usuario = current_app.config["HOTELARIA_USUARIO_TESTE"]
    admin_senha = current_app.config["HOTELARIA_SENHA_TESTE"]
    if _comparar_seguro(usuario_limpo, admin_usuario) and _comparar_seguro(senha_limpa, admin_senha):
        return {
            "usuario": admin_usuario,
            "andares_permitidos": None,
            "pode_configurar": True,
            "origem": "local",
            "roles": [],
            "permissions": [],
        }

    for conta in current_app.config.get("ENFERMAGEM_USUARIOS_SETOR", []):
        if (
            _comparar_seguro(usuario_limpo.lower(), conta["usuario"].lower())
            and _comparar_seguro(senha_limpa, conta["senha"])
        ):
            andares = conta.get("andares_permitidos")
            return {
                "usuario": conta["usuario"],
                "andares_permitidos": list(andares) if andares is not None else None,
                "pode_configurar": False,
                "origem": "local",
                "roles": [],
                "permissions": [],
            }

    return None


def autenticar_usuario_com_motivo(usuario, senha):
    usuario_limpo = (usuario or "").strip()
    senha_limpa = (senha or "").strip()
    if not usuario_limpo or not senha_limpa:
        return None, "Usuário ou senha inválidos."

    if current_app.config.get("AUTH_API_ALLOW_LOCAL_FALLBACK", True):
        perfil_local = _autenticar_local(usuario_limpo, senha_limpa)
        if perfil_local is not None:
            return perfil_local, None

    if api_configurada():
        resultado = autenticar_via_api(usuario_limpo, senha_limpa)
        if resultado.ok and resultado.dados:
            mapa = current_app.config.get("MAPA_ANDARES_POR_USUARIO", {})
            andares_restritos = mapa.get(usuario_limpo.lower())
            return {
                "usuario": resultado.dados["usuario"],
                "andares_permitidos": list(andares_restritos) if andares_restritos is not None else None,
                "pode_configurar": False,
                "origem": "api_central",
                "api_user_id": resultado.dados.get("id"),
                "roles": resultado.dados.get("roles", []),
                "permissions": resultado.dados.get("permissions", []),
            }, None
        return None, resultado.erro or "Usuário ou senha inválidos."

    return None, "Usuário ou senha inválidos."


def registrar_sessao_hotelaria(perfil):
    # O token Sanctum e a lista completa de `permissions` nunca são gravados
    # no cookie de sessão Flask (limite de 4 KB).
    session["hotelaria_logado"] = True
    session["hotelaria_usuario"] = perfil["usuario"]
    session["hotelaria_andares_permitidos"] = perfil.get("andares_permitidos")
    session["hotelaria_pode_configurar"] = bool(perfil["pode_configurar"])
    session["hotelaria_auth_origem"] = perfil.get("origem", "local")
    session.pop("hotelaria_roles", None)
    session.pop("hotelaria_permissions", None)


def limpar_sessao_hotelaria():
    # Intencionalmente NÃO chama POST /api/auth/logout da API Central.
    session.pop("hotelaria_logado", None)
    session.pop("hotelaria_usuario", None)
    session.pop("hotelaria_andares_permitidos", None)
    session.pop("hotelaria_pode_configurar", None)
    session.pop("hotelaria_auth_origem", None)
    session.pop("hotelaria_roles", None)
    session.pop("hotelaria_permissions", None)


def andares_permitidos_sessao():
    andares = session.get("hotelaria_andares_permitidos")
    if andares is None:
        return None
    return list(andares)


def andares_visiveis_sessao():
    restritos = andares_permitidos_sessao()
    if restritos is None:
        return list(ANDARES.keys())
    return [a for a in ANDARES.keys() if a in restritos]


def pode_acessar_andar(andar):
    restritos = andares_permitidos_sessao()
    if restritos is None:
        return True
    return andar in restritos


def pode_configurar_sessao():
    if not session.get("hotelaria_logado"):
        return False
    return bool(session.get("hotelaria_pode_configurar", False))


def login_requerido(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("hotelaria_logado"):
            if request.path.startswith("/hotelaria/api/"):
                return jsonify({"erro": "Login necessário."}), 401
            return redirect(url_for("hotelaria_pages.login", proximo=request.path))
        return f(*args, **kwargs)
    return decorated


def permissao_configuracoes_requerida(f):
    """Exige login administrativo E permissão para acessar Configurações da Hotelaria."""
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("hotelaria_logado"):
            if request.path.startswith("/hotelaria/api/"):
                return jsonify({"erro": "Login necessário."}), 401
            return redirect(url_for("hotelaria_pages.login", proximo=request.path))
        if not pode_configurar_sessao():
            if request.path.startswith("/hotelaria/api/"):
                return jsonify({"erro": "Sem permissão para acessar as configurações de Hotelaria."}), 403
            return render_template(
                "erro.html",
                codigo=403,
                mensagem="Você não tem permissão para acessar as configurações de Hotelaria.",
            ), 403
        return f(*args, **kwargs)
    return decorated
