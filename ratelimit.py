# -*- coding: utf-8 -*-
"""Limitador de tentativas em memória (janela deslizante) para conter força bruta.

Suporta dois níveis nos formulários de login:
  - Por (IP + usuário): bloqueia após 8 erros seguidos em 5 minutos e é limpo
    automaticamente quando o login é bem-sucedido.
  - Por IP: teto mais amplo (40 erros em 5 minutos) para proteger contra
    varredura de contas sem bloquear toda uma ala atrás do mesmo NAT/Wi-Fi.
"""
import threading
import time

_lock = threading.Lock()
_tentativas = {}  # chave -> [timestamps das tentativas recentes]


def _limpar_expiradas(marcas, limite_inferior):
    while marcas and marcas[0] < limite_inferior:
        marcas.pop(0)


def _faxina_se_preciso(limite_inferior):
    if len(_tentativas) > 500:
        for k in list(_tentativas.keys()):
            if not _tentativas[k] or _tentativas[k][-1] < limite_inferior:
                _tentativas.pop(k, None)


def esta_bloqueado(chave, max_tentativas=8, janela_segundos=300):
    """Retorna True se `chave` já atingiu o limite na janela atual."""
    agora = time.monotonic()
    limite_inferior = agora - janela_segundos
    with _lock:
        marcas = _tentativas.get(chave)
        if not marcas:
            return False
        _limpar_expiradas(marcas, limite_inferior)
        if not marcas:
            _tentativas.pop(chave, None)
            return False
        return len(marcas) >= max_tentativas


def registrar_falha(chave, janela_segundos=300):
    """Registra uma tentativa falha para `chave`."""
    agora = time.monotonic()
    limite_inferior = agora - janela_segundos
    with _lock:
        marcas = _tentativas.setdefault(chave, [])
        _limpar_expiradas(marcas, limite_inferior)
        marcas.append(agora)
        _faxina_se_preciso(limite_inferior)


def limpar_chave(chave):
    """Remove o histórico de falhas de `chave` (ex.: após login bem-sucedido)."""
    with _lock:
        _tentativas.pop(chave, None)


def permitido(chave, max_tentativas=8, janela_segundos=300):
    """Compatibilidade: verifica limite e já contabiliza a tentativa."""
    agora = time.monotonic()
    limite_inferior = agora - janela_segundos
    with _lock:
        marcas = _tentativas.setdefault(chave, [])
        _limpar_expiradas(marcas, limite_inferior)
        if len(marcas) >= max_tentativas:
            return False
        marcas.append(agora)
        _faxina_se_preciso(limite_inferior)
        return True


def limpar_para_testes():
    """Usado apenas por testes/depuração manual."""
    with _lock:
        _tentativas.clear()
