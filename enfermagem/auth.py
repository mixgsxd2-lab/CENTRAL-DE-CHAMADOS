# -*- coding: utf-8 -*-
"""Autenticação e autorização da área administrativa da Central de Chamados."""
from functools import wraps

from flask import g, jsonify, make_response, render_template, request

from auth_modulo import AutenticacaoModulo
from enfermagem.acesso import acesso_atual, tinha_acesso

auth_enfermagem = AutenticacaoModulo(
    prefixo="enfermagem",
    nome_modulo="Enfermagem",
    config_admin_usuario="ENFERMAGEM_USUARIO_TESTE",
    config_admin_senha="ENFERMAGEM_SENHA_TESTE",
    api_prefixo="/api/",
    endpoint_login="enfermagem_pages.login",
    endpoint_central="enfermagem_pages.central",
    template_login="enfermagem/login.html",
    prefixo_configuracoes="/enfermagem/configuracoes",
    herdar_pode_configurar_setor=True,
)

autenticar_usuario_com_motivo = auth_enfermagem.autenticar_com_motivo
autenticar_usuario = auth_enfermagem.autenticar
registrar_sessao_enfermagem = auth_enfermagem.registrar_sessao
limpar_sessao_enfermagem = auth_enfermagem.limpar_sessao
andares_permitidos_sessao = auth_enfermagem.andares_permitidos
andares_visiveis_sessao = auth_enfermagem.andares_visiveis
pode_acessar_andar = auth_enfermagem.pode_acessar_andar
pode_configurar_sessao = auth_enfermagem.pode_configurar
login_requerido = auth_enfermagem.login_requerido
permissao_configuracoes_requerida = auth_enfermagem.permissao_configuracoes_requerida


def tela_acesso_expirado():
    """Tela mostrada no celular do paciente quando a liberação do QR Code
    acabou (meia-noite ou 'Expirar acesso' na Central) ou nunca existiu."""
    resposta = make_response(render_template("enfermagem/acesso_expirado.html", expirado=tinha_acesso()), 403)
    resposta.headers["Cache-Control"] = "no-store"
    return resposta


def acesso_paciente_requerido(f):
    """Protege as telas/ações do paciente: só quem escaneou o QR Code do
    leito HOJE (e não foi revogado depois) pode usar — ver enfermagem/acesso.py.
    A liberação vigente fica em `g.acesso_paciente`."""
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
