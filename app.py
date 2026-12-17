# -*- coding: utf-8 -*-
import hmac
import logging
import mimetypes
import os
import secrets

from flask import Flask, g, jsonify, render_template, request, send_from_directory, session
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix

from config import Config
from db import init_db

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)


def create_app():
    mimetypes.add_type("font/woff2", ".woff2")
    app = Flask(__name__)
    app.config.from_object(Config)
    app.json.ensure_ascii = False
    app.json.sort_keys = False
    app.jinja_env.policies["json.dumps_kwargs"] = {"sort_keys": False}

    # SEC-05: impede subir em produção com SECRET_KEY ausente ou de dev
    if not app.config.get("DEBUG") and not app.config.get("TESTING"):
        chave = (app.config.get("SECRET_KEY") or "").strip()
        if not chave or chave == Config.SECRET_KEY_PADRAO_DEV or len(chave) < 16:
            raise RuntimeError(
                "SECRET_KEY insegura ou não configurada para produção (FLASK_DEBUG=0). "
                "Defina uma chave aleatória forte com pelo menos 16 caracteres."
            )

    # SEC-04: respeita X-Forwarded-For / X-Forwarded-Proto atrás de Ingress/proxy
    proxy_hops = int(app.config.get("TRUST_PROXY_COUNT") or 0)
    if proxy_hops > 0:
        app.wsgi_app = ProxyFix(
            app.wsgi_app,
            x_for=proxy_hops,
            x_proto=proxy_hops,
            x_host=proxy_hops,
            x_prefix=proxy_hops,
        )

    init_db(app)

    from portal.routes import portal_bp
    from enfermagem.routes import pages_bp as enfermagem_pages_bp
    from enfermagem.api import api_bp as enfermagem_api_bp
    from hotelaria.routes import hotelaria_pages, hotelaria_api

    app.register_blueprint(portal_bp)
    app.register_blueprint(enfermagem_pages_bp)
    app.register_blueprint(enfermagem_api_bp)
    app.register_blueprint(hotelaria_pages)
    app.register_blueprint(hotelaria_api)

    @app.get("/healthz")
    def healthz():
        """Sinal mínimo de disponibilidade para Docker e Kubernetes."""
        return "ok", 200, {"Content-Type": "text/plain; charset=utf-8"}

    @app.get("/manifest.webmanifest")
    def pwa_manifest():
        resp = send_from_directory(app.static_folder, "manifest.webmanifest", mimetype="application/manifest+json")
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.get("/sw.js")
    def pwa_service_worker():
        resp = send_from_directory(app.static_folder, "sw.js", mimetype="application/javascript")
        resp.headers["Service-Worker-Allowed"] = "/"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.errorhandler(404)
    def nao_encontrado(e):
        if _quer_json():
            return jsonify({"erro": "Não encontrado."}), 404
        return render_template("erro.html", codigo=404, mensagem="Página não encontrada."), 404

    @app.errorhandler(409)
    def conflito(e):
        if _quer_json():
            return jsonify({"erro": str(e.description or "Conflito.")}), 409
        return render_template("erro.html", codigo=409, mensagem="Conflito ao processar a solicitação."), 409

    @app.errorhandler(Exception)
    def erro_inesperado(e):
        if isinstance(e, HTTPException):
            return e

        if app.debug:
            raise e

        app.logger.exception("Erro inesperado em %s %s", request.method, request.path)
        if _quer_json():
            return jsonify({"erro": "Erro interno. Tente novamente em instantes."}), 500
        return render_template("erro.html", codigo=500, mensagem="Algo deu errado. Tente novamente em instantes."), 500

    @app.before_request
    def _seguranca_requisicao():
        g.csp_nonce = secrets.token_urlsafe(16)
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and app.config.get("CSRF_ENABLED", True):
            esperado = session.get("csrf_token")
            recebido = request.headers.get("X-CSRF-Token") or request.form.get("csrf_token")
            if not esperado or not recebido or not hmac.compare_digest(str(esperado), str(recebido)):
                if _quer_json():
                    return jsonify({"erro": "Token de segurança inválido ou sessão expirada. Recarregue a página."}), 403
                return render_template(
                    "erro.html",
                    codigo=403,
                    mensagem="Sessão expirada ou requisição inválida. Recarregue a página e tente novamente.",
                ), 403

    @app.context_processor
    def _injetar_seguranca_templates():
        token = session.get("csrf_token")
        if not token:
            token = secrets.token_urlsafe(32)
            session["csrf_token"] = token
        return {
            "csrf_token": token,
            "csp_nonce": getattr(g, "csp_nonce", ""),
        }

    @app.after_request
    def _cabecalhos_seguranca(resposta):
        nonce = getattr(g, "csp_nonce", "")
        script_src = f"'self' 'nonce-{nonce}'" if nonce else "'self'"
        resposta.headers.setdefault("X-Content-Type-Options", "nosniff")
        resposta.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        resposta.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        resposta.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; "
            f"script-src {script_src}; "
            "style-src 'self' 'unsafe-inline'; "
            "font-src 'self'; "
            "img-src 'self' data:; "
            "connect-src 'self'",
        )
        resposta.headers.setdefault("Permissions-Policy", "geolocation=(), camera=(), microphone=()")
        if app.config.get("SESSION_COOKIE_SECURE"):
            resposta.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        return resposta

    def _quer_json():
        return request.path.startswith("/api/") or request.path.startswith("/hotelaria/api/")

    from hotelaria.routes import iniciar_tarefa_background
    iniciar_tarefa_background(app)

    return app


app = create_app()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, debug=app.config["DEBUG"], threaded=True)
