# -*- coding: utf-8 -*-
"""Autenticação e autorização da Central de Hotelaria."""
from auth_modulo import AutenticacaoModulo

auth_hotelaria = AutenticacaoModulo(
    prefixo="hotelaria",
    nome_modulo="Hotelaria",
    config_admin_usuario="HOTELARIA_USUARIO_TESTE",
    config_admin_senha="HOTELARIA_SENHA_TESTE",
    api_prefixo="/hotelaria/api/",
    endpoint_login="hotelaria_pages.login",
    endpoint_central="hotelaria_pages.central",
    template_login="hotelaria/login.html",
    prefixo_configuracoes="/hotelaria/configuracoes",
    herdar_pode_configurar_setor=False,
)

autenticar_usuario_com_motivo = auth_hotelaria.autenticar_com_motivo
registrar_sessao_hotelaria = auth_hotelaria.registrar_sessao
limpar_sessao_hotelaria = auth_hotelaria.limpar_sessao
andares_permitidos_sessao = auth_hotelaria.andares_permitidos
andares_visiveis_sessao = auth_hotelaria.andares_visiveis
pode_acessar_andar = auth_hotelaria.pode_acessar_andar
pode_configurar_sessao = auth_hotelaria.pode_configurar
login_requerido = auth_hotelaria.login_requerido
permissao_configuracoes_requerida = auth_hotelaria.permissao_configuracoes_requerida
