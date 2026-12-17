# -*- coding: utf-8 -*-
from auth_api import formatar_profissional
from timeutils import formata_data_br, formata_hora
from enfermagem.constants import STATUS_LABELS
from enfermagem.priority import calcular_prioridade, excedeu_sla


def chamado_to_dict(chamado, incluir_prioridade=True, prioridade=None):
    prof = formatar_profissional(chamado.profissional_responsavel)
    dados = {
        "id": chamado.id,
        "andar": chamado.andar,
        "leito": chamado.leito,
        "categoria": chamado.categoria,
        "subcategoria": chamado.subcategoria,
        "detalhe": chamado.detalhe,
        "status": chamado.status,
        "status_label": STATUS_LABELS.get(chamado.status, chamado.status),
        "profissional_responsavel": prof["nome"],
        "profissional_paciente": prof["paciente"],
        "profissional_iniciais": prof["iniciais"],
        "atribuido_por": chamado.atribuido_por,
        "criado_em": formata_data_br(chamado.criado_em),
        "criado_em_hora": formata_hora(chamado.criado_em),
        "inicio_atendimento": formata_data_br(chamado.inicio_atendimento),
        "inicio_atendimento_hora": formata_hora(chamado.inicio_atendimento),
        "finalizado_em": formata_data_br(chamado.finalizado_em),
        "tempo_atendimento_min": chamado.tempo_atendimento_min(),
        "tempo_total_min": chamado.tempo_total_min(),
        "segundos_ate_finalizar": chamado.segundos_ate_poder_finalizar(),
        "avaliacao": chamado.avaliacao,
        "comentario_avaliacao": chamado.comentario_avaliacao,
    }

    if incluir_prioridade:
        prio = prioridade if prioridade is not None else calcular_prioridade(chamado)
        dados["prioridade"] = prio["tier"]
        dados["prioridade_label"] = prio["tier_label"]
        dados["prioridade_emoji"] = prio["tier_emoji"]
        dados["prioridade_score"] = prio["score"]
        dados["tempo_espera_min"] = prio["tempo_espera_min"]
        dados["sla_min"] = prio["sla_min"]
        dados["acima_do_tempo_esperado"] = excedeu_sla(prio["tier"], prio["tempo_espera_min"])

    return dados
