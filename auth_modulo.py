# -*- coding: utf-8 -*-
"""Autenticação e autorização reutilizável por módulo administrativo.

Unifica a lógica compartilhada entre Enfermagem e Hotelaria:
  1. Autenticação local (conta admin + contas de setor por andar) quando
     `AUTH_API_ALLOW_LOCAL_FALLBACK` está ativo.
  2. Autenticação via API Central de Serviços (`POST {AUTH_API_URL}/api/auth/login`)
     com restrição automática de andares via `MAPA_ANDARES_POR_USUARIO`.
  3. Gestão de sessão Flask, escopo de andares, decorators de proteção,
     fluxo de login com rate-limit (40/IP e 8/IP+usuário) e contexto de header.
"""
import hmac
from functools import wraps

from flask import (
    current_app, flash, jsonify, redirect, render_template, request, session, url_for,
)

from andares import ANDARES, andar_label
from auth_api import (
    api_configurada, autenticar_via_api, destino_seguro_pos_login, resumo_usuario_header,
)
from ratelimit import esta_bloqueado, limpar_chave, registrar_falha


def _comparar_seguro(a, b):
    return hmac.compare_digest(str(a or ""), str(b or ""))


class AutenticacaoModulo:
    """Encapsula autenticação, sessão e autorização de um módulo administrativo."""

    def __init__(
        self,
        *,
        prefixo,
        nome_modulo,
        config_admin_usuario,
        config_admin_senha,
        api_prefixo,
        endpoint_login,
        endpoint_central,
        template_login,
        prefixo_configuracoes,
        herdar_pode_configurar_setor=False,
    ):
        self.prefixo = prefixo
        self.nome_modulo = nome_modulo
        self.config_admin_usuario = config_admin_usuario
        self.config_admin_senha = config_admin_senha
        self.api_prefixo = api_prefixo
        self.endpoint_login = endpoint_login
        self.endpoint_central = endpoint_central
        self.template_login = template_login
        self.prefixo_configuracoes = prefixo_configuracoes
        self.herdar_pode_configurar_setor = herdar_pode_configurar_setor

        self._k_logado = f"{prefixo}_logado"
        self._k_usuario = f"{prefixo}_usuario"
        self._k_andares = f"{prefixo}_andares_permitidos"
        self._k_configurar = f"{prefixo}_pode_configurar"
        self._k_origem = f"{prefixo}_auth_origem"
        self._k_roles = f"{prefixo}_roles"
        self._k_permissions = f"{prefixo}_permissions"

    def _autenticar_local(self, usuario_limpo, senha_limpa):
        admin_usuario = current_app.config[self.config_admin_usuario]
        admin_senha = current_app.config[self.config_admin_senha]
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
                pode_configurar = bool(conta.get("pode_configurar", False)) if self.herdar_pode_configurar_setor else False
                return {
                    "usuario": conta["usuario"],
                    "andares_permitidos": list(andares) if andares is not None else None,
                    "pode_configurar": pode_configurar,
                    "origem": "local",
                    "roles": [],
                    "permissions": [],
                }

        return None

    def _eh_usuario_admin_local(self, usuario_limpo):
        admin_usuario = current_app.config.get(self.config_admin_usuario) or ""
        return bool(admin_usuario) and _comparar_seguro(usuario_limpo.lower(), admin_usuario.lower())

    def autenticar_detalhado(self, usuario, senha):
        """Valida credenciais (contas locais e/ou API Central) e retorna
        `(perfil, mensagem_erro, categoria)`.

        `categoria`: `"credenciais"` | `"aviso"` | `"indisponivel"` | `None`.
        """
        usuario_limpo = (usuario or "").strip()
        senha_limpa = (senha or "").strip()
        if not usuario_limpo or not senha_limpa:
            return None, "Usuário ou senha inválidos.", "credenciais"

        fallback_local = current_app.config.get("AUTH_API_ALLOW_LOCAL_FALLBACK", True)
        if fallback_local:
            perfil_local = self._autenticar_local(usuario_limpo, senha_limpa)
            if perfil_local is not None:
                return perfil_local, None, None
            # Conta administrativa local (ex.: Admin / Enfermagem) com senha incorreta:
            # não envia para a API externa para evitar falsos erros de indisponibilidade.
            if self._eh_usuario_admin_local(usuario_limpo):
                return None, "Usuário ou senha inválidos.", "credenciais"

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
                }, None, None
            return None, resultado.erro or "Usuário ou senha inválidos.", resultado.categoria

        return None, "Usuário ou senha inválidos.", "credenciais"

    def autenticar_com_motivo(self, usuario, senha):
        """Valida credenciais (contas locais e/ou API Central) e retorna `(perfil, mensagem_erro)`."""
        perfil, erro, _categoria = self.autenticar_detalhado(usuario, senha)
        return perfil, erro

    def autenticar(self, usuario, senha):
        perfil, _erro = self.autenticar_com_motivo(usuario, senha)
        return perfil

    def registrar_sessao(self, perfil):
        # O token Sanctum e a lista completa de `permissions` nunca são gravados
        # no cookie assinado de sessão Flask (limite de 4 KB).
        session[self._k_logado] = True
        session[self._k_usuario] = perfil["usuario"]
        session[self._k_andares] = perfil.get("andares_permitidos")
        session[self._k_configurar] = bool(perfil["pode_configurar"])
        session[self._k_origem] = perfil.get("origem", "local")
        session.pop(self._k_roles, None)
        session.pop(self._k_permissions, None)

    def limpar_sessao(self):
        # Intencionalmente NÃO chama POST /api/auth/logout da API Central, pois
        # aquele endpoint revoga todos os tokens do usuário em outros aplicativos.
        for chave in (
            self._k_logado, self._k_usuario, self._k_andares,
            self._k_configurar, self._k_origem, self._k_roles, self._k_permissions,
        ):
            session.pop(chave, None)

    def andares_permitidos(self):
        andares = session.get(self._k_andares)
        if andares is None:
            return None
        return list(andares)

    def andares_visiveis(self):
        restritos = self.andares_permitidos()
        if restritos is None:
            return list(ANDARES.keys())
        return [a for a in ANDARES.keys() if a in restritos]

    def pode_acessar_andar(self, andar):
        restritos = self.andares_permitidos()
        if restritos is None:
            return True
        return andar in restritos

    def pode_configurar(self):
        if not session.get(self._k_logado):
            return False
        return bool(session.get(self._k_configurar, False))

    def _resposta_nao_autenticado(self):
        if request.path.startswith(self.api_prefixo):
            return jsonify({"erro": "Login necessário."}), 401
        return redirect(url_for(self.endpoint_login, proximo=request.path))

    def login_requerido(self, f):
        @wraps(f)
        def decorated(*args, **kwargs):
            if not session.get(self._k_logado):
                return self._resposta_nao_autenticado()
            return f(*args, **kwargs)
        return decorated

    def permissao_configuracoes_requerida(self, f):
        @wraps(f)
        def decorated(*args, **kwargs):
            if not session.get(self._k_logado):
                return self._resposta_nao_autenticado()
            if not self.pode_configurar():
                if request.path.startswith(self.api_prefixo):
                    return jsonify({"erro": f"Sem permissão para acessar as configurações de {self.nome_modulo}."}), 403
                return render_template(
                    "erro.html",
                    codigo=403,
                    mensagem=f"Você não tem permissão para acessar as configurações de {self.nome_modulo}.",
                ), 403
            return f(*args, **kwargs)
        return decorated

    def contexto_template(self):
        restritos = self.andares_permitidos()
        labels_restritos = [andar_label(a) for a in restritos] if restritos is not None else None
        pode_cfg = self.pode_configurar()
        usuario_header = None
        if session.get(self._k_logado):
            usuario_header = resumo_usuario_header(
                session.get(self._k_usuario),
                origem=session.get(self._k_origem, "local"),
                pode_configurar=pode_cfg,
                andares_restritos=labels_restritos,
            )
        return {
            f"{self.prefixo}_pode_configurar": pode_cfg,
            f"{self.prefixo}_andares_restritos": labels_restritos,
            f"{self.prefixo}_usuario_header": usuario_header,
        }

    def processar_login(self):
        if request.method == "POST":
            usuario = request.form.get("usuario", "").strip()
            senha = request.form.get("senha", "").strip()
            ip = request.remote_addr or "desconhecido"
            chave_ip = f"{self.prefixo}:ip:{ip}"
            chave_usr = f"{self.prefixo}:usr:{ip}:{usuario.lower()}"

            if esta_bloqueado(chave_ip, max_tentativas=40) or esta_bloqueado(chave_usr, max_tentativas=8):
                flash("Muitas tentativas de login. Aguarde alguns minutos e tente novamente.", "aviso")
                return render_template(self.template_login), 429

            perfil, erro, categoria = self.autenticar_detalhado(usuario, senha)
            if perfil is not None:
                limpar_chave(chave_usr)
                self.registrar_sessao(perfil)
                padrao = url_for(self.endpoint_central)
                proximo = destino_seguro_pos_login(request.args.get("proximo"), padrao)
                if not perfil["pode_configurar"] and proximo.startswith(self.prefixo_configuracoes):
                    proximo = padrao
                return redirect(proximo)
            if categoria != "indisponivel":
                registrar_falha(chave_ip)
                registrar_falha(chave_usr)
            flash(erro or "Usuário ou senha inválidos.", categoria or "credenciais")
        return render_template(self.template_login)
