# -*- coding: utf-8 -*-
"""Autenticação e autorização da área administrativa da Central de Chamados.

Centraliza a validação de credenciais e o escopo de permissões de sessão
(andares permitidos e acesso às Configurações). Foi estruturado com uma
interface única (`autenticar_usuario`) para facilitar a futura integração
com o banco de dados de autenticação já existente sem precisar alterar
rotas, APIs ou templates.
"""
import hmac
from functools import wraps

from flask import (
    current_app, g, jsonify, make_response, redirect, render_template,
    request, session, url_for,
)

from andares import ANDARES
from enfermagem.acesso import acesso_atual, tinha_acesso


def _comparar_seguro(a, b):
    return hmac.compare_digest(str(a or ""), str(b or ""))


def autenticar_usuario(usuario, senha):
    """Valida credenciais e retorna o perfil de permissões do usuário, ou None.

    Estrutura retornada:
        {
            "usuario": str,
            "andares_permitidos": list[str] | None,  # None = todos os andares
            "pode_configurar": bool,
        }
    """
    usuario_limpo = (usuario or "").strip()
    senha_limpa = (senha or "").strip()
    if not usuario_limpo or not senha_limpa:
        return None

    admin_usuario = current_app.config["ENFERMAGEM_USUARIO_TESTE"]
    admin_senha = current_app.config["ENFERMAGEM_SENHA_TESTE"]
    if _comparar_seguro(usuario_limpo, admin_usuario) and _comparar_seguro(senha_limpa, admin_senha):
        return {
            "usuario": admin_usuario,
            "andares_permitidos": None,
            "pode_configurar": True,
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
                "pode_configurar": bool(conta.get("pode_configurar", False)),
            }

    return None


def registrar_sessao_enfermagem(perfil):
    session["enfermagem_logado"] = True
    session["enfermagem_usuario"] = perfil["usuario"]
    session["enfermagem_andares_permitidos"] = perfil["andares_permitidos"]
    session["enfermagem_pode_configurar"] = bool(perfil["pode_configurar"])


def limpar_sessao_enfermagem():
    session.pop("enfermagem_logado", None)
    session.pop("enfermagem_usuario", None)
    session.pop("enfermagem_andares_permitidos", None)
    session.pop("enfermagem_pode_configurar", None)


def andares_permitidos_sessao():
    """Retorna a lista de andares permitidos ao usuário logado, ou None se
    ele tiver acesso irrestrito a todos os andares."""
    andares = session.get("enfermagem_andares_permitidos")
    if andares is None:
        return None
    return list(andares)


def andares_visiveis_sessao():
    """Lista de andares que o usuário logado pode visualizar na UI/métricas."""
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
    """Retorna True se o usuário logado pode acessar Configurações de Enfermagem."""
    if not session.get("enfermagem_logado"):
        return False
    return bool(session.get("enfermagem_pode_configurar", True))


def login_requerido(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("enfermagem_logado"):
            if request.path.startswith("/api/"):
                return jsonify({"erro": "Login necessário."}), 401
            return redirect(url_for("enfermagem_pages.login", proximo=request.path))
        return f(*args, **kwargs)
    return decorated


def permissao_configuracoes_requerida(f):
    """Exige login administrativo E permissão para acessar Configurações
    (leitos, QR Codes, controle de acesso de pacientes)."""
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("enfermagem_logado"):
            if request.path.startswith("/api/"):
                return jsonify({"erro": "Login necessário."}), 401
            return redirect(url_for("enfermagem_pages.login", proximo=request.path))
        if not pode_configurar_sessao():
            if request.path.startswith("/api/"):
                return jsonify({"erro": "Sem permissão para acessar as configurações de Enfermagem."}), 403
            return render_template(
                "erro.html",
                codigo=403,
                mensagem="Você não tem permissão para acessar as configurações de Enfermagem.",
            ), 403
        return f(*args, **kwargs)
    return decorated


def tela_acesso_expirado():
    """Tela mostrada no celular do paciente quando a liberação do QR Code
    acabou (meia-noite ou "Expirar acesso" na Central) ou nunca existiu."""
    resposta = make_response(render_template("enfermagem/acesso_expirado.html", expirado=tinha_acesso()), 403)
    resposta.headers["Cache-Control"] = "no-store"
    return resposta


def acesso_paciente_requerido(f):
    """Protege as telas/ações do paciente: só quem escaneou o QR Code do
    leito HOJE (e não foi revogado depois) pode usar — ver
    enfermagem/acesso.py. A liberação vigente fica em `g.acesso_paciente`."""
    @wraps(f)
    def decorated(*args, **kwargs):
        acesso = acesso_atual()
        if acesso is None:
            if request.path.startswith("/api/"):
                return jsonify({
                    "erro": "Acesso expirado. Escaneie o QR Code do seu leito.",
                    "acesso_expirado": True,
                }), 403
            return tela_acesso_expirado()
        g.acesso_paciente = acesso
        return f(*args, **kwargs)
    return decorated
