# -*- coding: utf-8 -*-
"""Barramento de eventos em tempo real via Server-Sent Events (SSE).

Substitui o polling constante por push orientado a eventos: cada tela abre uma
única conexão `EventSource` silenciosa e só reconsulta dados quando um evento
relevante realmente acontece (criação, assumir, finalizar, avaliação, mensagem
ou expiração de acesso).

Compatível tanto com o servidor de desenvolvimento (`threaded=True`) quanto
com Gunicorn usando worker `gevent` (que faz monkey-patch transparente de
`threading` e `queue` para suportar centenas de streams simultâneos em 1 pod).
"""
import json
import queue
import threading

from flask import Response, stream_with_context

HEARTBEAT_SEGUNDOS = 25
TAMANHO_FILA_CLIENTE = 32


class _Assinante:
    __slots__ = ("canais", "filtro", "fila")

    def __init__(self, canais, filtro=None):
        self.canais = frozenset(canais)
        self.filtro = filtro
        self.fila = queue.Queue(maxsize=TAMANHO_FILA_CLIENTE)


class _BrokerEventos:
    def __init__(self):
        self._lock = threading.Lock()
        self._assinantes = set()

    def inscrever(self, canais, filtro=None):
        assinante = _Assinante(canais, filtro=filtro)
        with self._lock:
            self._assinantes.add(assinante)
        return assinante

    def desinscrever(self, assinante):
        with self._lock:
            self._assinantes.discard(assinante)

    def publicar(self, canais, evento, dados=None):
        if isinstance(canais, str):
            canais = (canais,)
        conjunto_canais = set(canais)
        payload = dados if isinstance(dados, dict) else {}

        with self._lock:
            snapshot = list(self._assinantes)

        mensagem = (evento, payload)
        for assinante in snapshot:
            if not (assinante.canais & conjunto_canais):
                continue
            if assinante.filtro is not None:
                try:
                    if not assinante.filtro(evento, payload):
                        continue
                except Exception:
                    continue
            try:
                assinante.fila.put_nowait(mensagem)
            except queue.Full:
                # Cliente lento: descarta o evento mais antigo para manter o
                # mais recente sem bloquear quem publicou.
                try:
                    assinante.fila.get_nowait()
                except queue.Empty:
                    pass
                try:
                    assinante.fila.put_nowait(mensagem)
                except queue.Full:
                    pass

    def total_assinantes(self):
        with self._lock:
            return len(self._assinantes)


broker = _BrokerEventos()


def notificar_enfermagem(tipo, chamado_id=None, andar=None):
    canais = ["enfermagem"]
    if chamado_id is not None:
        canais.append(f"enfermagem:chamado:{chamado_id}")
    broker.publicar(canais, "enfermagem", {
        "tipo": tipo,
        "id": chamado_id,
        "andar": andar,
    })


def notificar_acesso(tipo, andar=None, leito=None, todos=False):
    broker.publicar("enfermagem:acesso", "acesso", {
        "tipo": tipo,
        "andar": andar,
        "leito": leito,
        "todos": bool(todos),
    })


def notificar_hotelaria(tipo, chamado_id=None, andar=None):
    canais = ["hotelaria"]
    if chamado_id is not None:
        canais.append(f"hotelaria:chamado:{chamado_id}")
    broker.publicar(canais, "hotelaria", {
        "tipo": tipo,
        "id": chamado_id,
        "andar": andar,
    })


def stream_sse(canais, filtro=None, heartbeat_seg=HEARTBEAT_SEGUNDOS):
    """Cria uma `Response` Flask de Server-Sent Events com heartbeat e limpeza
    automática ao desconectar o cliente."""
    assinante = broker.inscrever(canais, filtro=filtro)

    def gerador():
        try:
            # Comentário inicial faz o navegador disparar `onopen` imediatamente
            # e define o tempo de reconexão padrão em 3 segundos.
            yield "retry: 3000\n: conectado\n\n"
            while True:
                try:
                    evento, dados = assinante.fila.get(timeout=heartbeat_seg)
                    corpo = json.dumps(dados, ensure_ascii=False)
                    yield f"event: {evento}\ndata: {corpo}\n\n"
                except queue.Empty:
                    yield ": ping\n\n"
        except GeneratorExit:
            pass
        finally:
            broker.desinscrever(assinante)

    resposta = Response(
        stream_with_context(gerador()),
        mimetype="text/event-stream; charset=utf-8",
    )
    resposta.headers["Cache-Control"] = "no-cache, no-transform"
    resposta.headers["X-Accel-Buffering"] = "no"
    resposta.headers["Connection"] = "keep-alive"
    return resposta
