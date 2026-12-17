# -*- coding: utf-8 -*-
"""Serviço de Notificações Web Push (RFC 8030 + VAPID RFC 8292).

Envia alertas em segundo plano (tela bloqueada / app fechado) para celulares
Android, iOS (PWA 16.4+) e desktop sem depender de Firebase SDK proprietário.

Controles de segurança embutidos:
  - Allowlist estrita de domínios de Push Service (bloqueia SSRF).
  - Validação criptográfica do formato de `p256dh` (P-256, 65 bytes, prefixo 0x04)
    e `auth` (16 bytes).
  - Escopo obrigatório por módulo (`enfermagem`/`hotelaria`) e `andares_permitidos`
    provenientes exclusivamente da sessão autenticada (fail-closed).
  - Cota de dispositivos ativos por usuário (anti-abuso / DoS).
  - Envio assíncrono não-bloqueante compatível com `gevent` e threads, sem nunca
    registrar chaves privadas, `p256dh`, `auth` ou tokens de endpoint em logs.
"""
import base64
import ipaddress
import json
import logging
import sys
import threading
from urllib.parse import urlparse

from andares import andar_label
from db import get_db, nova_conexao_standalone
from timeutils import agora, para_texto

logger = logging.getLogger(__name__)

_MODULOS_VALIDOS = frozenset({"enfermagem", "hotelaria"})
_HOSTS_EXATOS_PERMITIDOS = frozenset({
    "fcm.googleapis.com",
    "android.googleapis.com",
    "web.push.apple.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
})
_SUFIXOS_HOST_PERMITIDOS = (
    ".push.apple.com",
    ".push.services.mozilla.com",
    ".notify.windows.com",
    ".fcm.googleapis.com",
)

MAX_ENDPOINT_LEN = 2048
MAX_DISPOSITIVOS_POR_USUARIO = 20
MAX_FALHAS_CONSECUTIVAS = 5
PUSH_HTTP_TIMEOUT = 8

VIBRACAO_POR_PRIORIDADE = {
    "critica": [300, 120, 300, 120, 500],
    "media": [200, 100, 200],
    "baixa": [150],
}

try:
    from pywebpush import webpush as _pywebpush_send, WebPushException
except ImportError:  # pragma: no cover — degradação graciosa se não instalado
    _pywebpush_send = None

    class WebPushException(Exception):
        response = None


def _b64url_decode(texto):
    if not isinstance(texto, str) or not texto:
        return None
    if any(ch.isspace() for ch in texto):
        return None
    pad = "=" * ((4 - len(texto) % 4) % 4)
    try:
        return base64.urlsafe_b64decode((texto + pad).encode("ascii"))
    except Exception:
        return None


def _mascarar_endpoint(endpoint):
    try:
        parsed = urlparse(endpoint or "")
        return f"{parsed.scheme}://{parsed.hostname}/..."
    except Exception:
        return "<endpoint-invalido>"


def validar_endpoint_push(endpoint):
    """Valida que `endpoint` é uma URL HTTPS de um Push Service oficial (anti-SSRF)."""
    if not isinstance(endpoint, str):
        return None, "Endpoint de notificação inválido."
    valor = endpoint.strip()
    if not valor or len(valor) > MAX_ENDPOINT_LEN:
        return None, "Endpoint de notificação inválido."
    if any(ord(ch) <= 32 or ord(ch) == 127 for ch in valor):
        return None, "Endpoint de notificação contém caracteres inválidos."

    try:
        parsed = urlparse(valor)
    except Exception:
        return None, "Endpoint de notificação malformado."

    if parsed.scheme != "https":
        return None, "Endpoint de notificação deve usar HTTPS."
    if parsed.username or parsed.password:
        return None, "Endpoint de notificação inválido."
    if parsed.port not in (None, 443):
        return None, "Porta de endpoint de notificação não permitida."
    if not parsed.path or parsed.path == "/":
        return None, "Endpoint de notificação incompleto."

    host = (parsed.hostname or "").lower().rstrip(".")
    if not host or ".." in host or not all(part and part.replace("-", "").isalnum() for part in host.split(".")):
        return None, "Host de endpoint de notificação inválido."

    # Bloqueia literais IPv4/IPv6 (localhost, RFC1918, metadata AWS 169.254.169.254 etc.)
    try:
        ipaddress.ip_address(host)
        return None, "Endpoint de notificação por IP não é permitido."
    except ValueError:
        pass

    host_ok = (
        host in _HOSTS_EXATOS_PERMITIDOS
        or any(host.endswith(sufixo) and len(host) > len(sufixo) for sufixo in _SUFIXOS_HOST_PERMITIDOS)
    )
    if not host_ok:
        return None, "Provedor de notificação push não suportado."

    return valor, None


def validar_chaves_push(p256dh, auth):
    """Valida as chaves criptográficas da inscrição Web Push (`p256dh` e `auth`)."""
    raw_p256dh = _b64url_decode(p256dh)
    if raw_p256dh is None or len(raw_p256dh) != 65 or raw_p256dh[0] != 0x04:
        return None, None, "Chave pública p256dh inválida."

    raw_auth = _b64url_decode(auth)
    if raw_auth is None or len(raw_auth) != 16:
        return None, None, "Chave auth inválida."

    return p256dh.strip(), auth.strip(), None


def validar_inscricao_payload(dados):
    """Valida o JSON enviado pelo navegador (`PushSubscription.toJSON()`)."""
    if not isinstance(dados, dict):
        return None, "Dados de inscrição inválidos."

    endpoint, erro_ep = validar_endpoint_push(dados.get("endpoint"))
    if erro_ep:
        return None, erro_ep

    chaves = dados.get("keys")
    if not isinstance(chaves, dict):
        return None, "Chaves de criptografia ausentes na inscrição."

    p256dh, auth, erro_chaves = validar_chaves_push(chaves.get("p256dh"), chaves.get("auth"))
    if erro_chaves:
        return None, erro_chaves

    return {"endpoint": endpoint, "p256dh": p256dh, "auth": auth}, None


def web_push_habilitado(cfg):
    return bool(
        _pywebpush_send is not None
        and (cfg.get("VAPID_PUBLIC_KEY") or "").strip()
        and (cfg.get("VAPID_PRIVATE_KEY") or "").strip()
    )


def salvar_inscricao(modulo, usuario, andares_permitidos, inscricao):
    if modulo not in _MODULOS_VALIDOS:
        raise ValueError(f"Módulo inválido: {modulo!r}")

    usuario_limpo = (usuario or "").strip()[:255] or "Equipe"
    andares_json = json.dumps(list(andares_permitidos), ensure_ascii=False) if andares_permitidos is not None else None
    agora_txt = para_texto(agora())

    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            """INSERT INTO push_inscricoes
               (modulo, usuario, andares_permitidos, endpoint, p256dh, auth, ativo, criado_em, atualizado_em, falhas_consecutivas)
               VALUES (%s, %s, %s, %s, %s, %s, TRUE, %s, %s, 0)
               ON CONFLICT (modulo, endpoint) DO UPDATE SET
                   usuario = EXCLUDED.usuario,
                   andares_permitidos = EXCLUDED.andares_permitidos,
                   p256dh = EXCLUDED.p256dh,
                   auth = EXCLUDED.auth,
                   ativo = TRUE,
                   atualizado_em = EXCLUDED.atualizado_em,
                   falhas_consecutivas = 0
               RETURNING id""",
            (
                modulo, usuario_limpo, andares_json,
                inscricao["endpoint"], inscricao["p256dh"], inscricao["auth"],
                agora_txt, agora_txt,
            ),
        )
        row_id = cursor.fetchone()["id"]

        # Cota de dispositivos ativos por (modulo, usuario): desativa os mais antigos excedentes
        cursor.execute(
            """SELECT id FROM push_inscricoes
               WHERE modulo = %s AND usuario = %s AND ativo = TRUE
               ORDER BY COALESCE(ultimo_uso_em, atualizado_em) DESC, id DESC
               OFFSET %s""",
            (modulo, usuario_limpo, MAX_DISPOSITIVOS_POR_USUARIO),
        )
        excedentes = [r["id"] for r in cursor.fetchall()]
        if excedentes:
            cursor.execute(
                "UPDATE push_inscricoes SET ativo = FALSE, atualizado_em = %s WHERE id = ANY(%s)",
                (agora_txt, excedentes),
            )
    db.commit()
    return row_id


def desativar_inscricao(modulo, usuario, endpoint):
    if modulo not in _MODULOS_VALIDOS or not isinstance(endpoint, str) or not endpoint.strip():
        return False
    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            """UPDATE push_inscricoes
               SET ativo = FALSE, atualizado_em = %s
               WHERE modulo = %s AND usuario = %s AND endpoint = %s AND ativo = TRUE""",
            (para_texto(agora()), modulo, (usuario or "").strip(), endpoint.strip()),
        )
        alteradas = cursor.rowcount
    db.commit()
    return alteradas > 0


def _inscricao_recebe_andar(andares_json, andar):
    """Fail-closed: se o inscrito possui restrição de andares, só recebe eventos
    explicitamente pertencentes a um de seus andares permitidos."""
    if andares_json is None:
        return True
    try:
        permitidos = json.loads(andares_json)
    except (TypeError, ValueError):
        return False
    if not isinstance(permitidos, list):
        return False
    if not andar:
        return False
    return andar in permitidos


def _despachar_async(fn, *args):
    _gevent = sys.modules.get("gevent")
    _monkey = sys.modules.get("gevent.monkey")
    if _gevent is not None and _monkey is not None and _monkey.is_module_patched("socket"):
        _gevent.spawn(fn, *args)
    else:
        t = threading.Thread(target=fn, args=args, daemon=True)
        t.start()


def _enviar_para_lista(app, inscricoes, payload_dict):
    if not inscricoes or not web_push_habilitado(app.config):
        return

    vapid_private = app.config["VAPID_PRIVATE_KEY"].strip()
    vapid_subject = (app.config.get("VAPID_SUBJECT") or "mailto:ti@hospitalriogrande.com.br").strip()
    dados_json = json.dumps(payload_dict, ensure_ascii=False)
    ttl = 300 if payload_dict.get("prioridade") == "critica" else 1800

    sucesso_ids = []
    remover_ids = []
    falha_ids = []

    for item in inscricoes:
        sub_info = {
            "endpoint": item["endpoint"],
            "keys": {"p256dh": item["p256dh"], "auth": item["auth"]},
        }
        try:
            _pywebpush_send(
                subscription_info=sub_info,
                data=dados_json,
                vapid_private_key=vapid_private,
                vapid_claims={"sub": vapid_subject},
                ttl=ttl,
                timeout=PUSH_HTTP_TIMEOUT,
            )
            sucesso_ids.append(item["id"])
        except WebPushException as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            if status in (404, 410):
                remover_ids.append(item["id"])
            else:
                falha_ids.append(item["id"])
                logger.warning(
                    "Falha Web Push (HTTP %s) para %s (id=%s).",
                    status, _mascarar_endpoint(item["endpoint"]), item["id"],
                )
        except Exception as exc:
            falha_ids.append(item["id"])
            logger.warning(
                "Erro de rede Web Push (%s) para %s (id=%s).",
                type(exc).__name__, _mascarar_endpoint(item["endpoint"]), item["id"],
            )

    conn = None
    try:
        conn = nova_conexao_standalone(app)
        agora_txt = para_texto(agora())
        with conn.cursor() as cursor:
            if sucesso_ids:
                cursor.execute(
                    "UPDATE push_inscricoes SET ultimo_uso_em = %s, falhas_consecutivas = 0 WHERE id = ANY(%s)",
                    (agora_txt, sucesso_ids),
                )
            if remover_ids:
                cursor.execute(
                    "UPDATE push_inscricoes SET ativo = FALSE, atualizado_em = %s WHERE id = ANY(%s)",
                    (agora_txt, remover_ids),
                )
            if falha_ids:
                cursor.execute(
                    """UPDATE push_inscricoes
                       SET falhas_consecutivas = falhas_consecutivas + 1,
                           ativo = CASE WHEN falhas_consecutivas + 1 >= %s THEN FALSE ELSE ativo END,
                           atualizado_em = %s
                       WHERE id = ANY(%s)""",
                    (MAX_FALHAS_CONSECUTIVAS, agora_txt, falha_ids),
                )
        conn.commit()
    except Exception:
        logger.exception("Falha ao atualizar status das inscrições Web Push.")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _tarefa_push_novo_chamado(app, modulo, andar, payload_dict):
    conn = None
    try:
        conn = nova_conexao_standalone(app)
        with conn.cursor() as cursor:
            cursor.execute(
                """SELECT id, endpoint, p256dh, auth, andares_permitidos
                   FROM push_inscricoes
                   WHERE modulo = %s AND ativo = TRUE""",
                (modulo,),
            )
            todas = cursor.fetchall()
    except Exception:
        logger.exception("Falha ao consultar inscrições Web Push (%s).", modulo)
        return
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    destinatarios = [
        row for row in todas
        if _inscricao_recebe_andar(row["andares_permitidos"], andar)
    ]
    if destinatarios:
        _enviar_para_lista(app, destinatarios, payload_dict)


def disparar_push_enfermagem(app, chamado_dict):
    """Dispara Web Push assíncrono para novos chamados de Enfermagem."""
    if not web_push_habilitado(app.config):
        return
    prioridade = chamado_dict.get("prioridade") or "media"
    emoji = chamado_dict.get("prioridade_emoji") or "🔔"
    rotulo = chamado_dict.get("prioridade_label") or "Novo chamado"
    andar = chamado_dict.get("andar") or ""
    leito = chamado_dict.get("leito") or ""
    categoria = chamado_dict.get("categoria") or ""
    subcategoria = chamado_dict.get("subcategoria") or ""
    chamado_id = chamado_dict.get("id")

    local_txt = f"{andar_label(andar)} · " if andar else ""
    payload = {
        "titulo": f"{emoji} {rotulo} · Leito {leito}",
        "corpo": f"{local_txt}{categoria} — {subcategoria}",
        "modulo": "enfermagem",
        "chamado_id": chamado_id,
        "prioridade": prioridade,
        "tag": f"enfermagem-chamado-{chamado_id}",
        "url": f"/enfermagem/central?chamado={chamado_id}",
        "vibrate": VIBRACAO_POR_PRIORIDADE.get(prioridade, VIBRACAO_POR_PRIORIDADE["media"]),
        "requireInteraction": prioridade == "critica",
    }
    _despachar_async(_tarefa_push_novo_chamado, app, "enfermagem", andar, payload)


def disparar_push_hotelaria(app, chamado_dict):
    """Dispara Web Push assíncrono para novos pedidos de Hotelaria."""
    if not web_push_habilitado(app.config):
        return
    andar = chamado_dict.get("andar") or ""
    leito = chamado_dict.get("leito") or ""
    servico = chamado_dict.get("servico_nome") or "Hotelaria"
    desc = (chamado_dict.get("descricao_exibicao") or chamado_dict.get("descricao") or "").strip()[:120]
    chamado_id = chamado_dict.get("id")

    local_txt = f"{andar_label(andar)} · " if andar else ""
    payload = {
        "titulo": f"🛎️ {servico} · Leito {leito}",
        "corpo": f"{local_txt}{desc}" if desc else f"{local_txt}Nova solicitação de {servico}",
        "modulo": "hotelaria",
        "chamado_id": chamado_id,
        "prioridade": "media",
        "tag": f"hotelaria-chamado-{chamado_id}",
        "url": f"/hotelaria/central?chamado={chamado_id}",
        "vibrate": VIBRACAO_POR_PRIORIDADE["media"],
        "requireInteraction": False,
    }
    _despachar_async(_tarefa_push_novo_chamado, app, "hotelaria", andar, payload)


def enviar_push_teste(app, modulo, usuario, endpoint):
    """Envia uma notificação push de teste apenas para o dispositivo do próprio usuário."""
    if not web_push_habilitado(app.config):
        return False, "Notificações Web Push não estão configuradas no servidor (chaves VAPID ausentes)."

    ep_valido, erro_ep = validar_endpoint_push(endpoint)
    if erro_ep:
        return False, erro_ep

    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            """SELECT id, endpoint, p256dh, auth
               FROM push_inscricoes
               WHERE modulo = %s AND usuario = %s AND endpoint = %s AND ativo = TRUE""",
            (modulo, (usuario or "").strip(), ep_valido),
        )
        row = cursor.fetchone()
    if row is None:
        return False, "Este dispositivo não está inscrito para notificações push."

    nome_modulo = "Central de Enfermagem" if modulo == "enfermagem" else "Central de Hotelaria"
    url_destino = "/enfermagem/central" if modulo == "enfermagem" else "/hotelaria/central"
    payload = {
        "titulo": f"🔔 Teste de alerta · {nome_modulo}",
        "corpo": "Notificações visuais, sonoras e de vibração ativas neste dispositivo.",
        "modulo": modulo,
        "prioridade": "critica",
        "tag": f"teste-push-{modulo}",
        "url": url_destino,
        "vibrate": VIBRACAO_POR_PRIORIDADE["critica"],
        "requireInteraction": False,
        "teste": True,
    }
    _despachar_async(_enviar_para_lista, app, [dict(row)], payload)
    return True, None


def gerar_chaves_vapid():
    """Utilitário para gerar um par de chaves VAPID (ECDSA P-256) pronto para `.env` / K8s Secret."""
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    chave_priv = ec.generate_private_key(ec.SECP256R1())
    priv_bytes = chave_priv.private_numbers().private_value.to_bytes(32, "big")
    pub_bytes = chave_priv.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)

    priv_b64 = base64.urlsafe_b64encode(priv_bytes).rstrip(b"=").decode("ascii")
    pub_b64 = base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode("ascii")
    return pub_b64, priv_b64


if __name__ == "__main__":
    pub, priv = gerar_chaves_vapid()
    print(f"VAPID_PUBLIC_KEY={pub}")
    print(f"VAPID_PRIVATE_KEY={priv}")
    print("VAPID_SUBJECT=mailto:ti@hospitalriogrande.com.br")
