# -*- coding: utf-8 -*-
from datetime import datetime
import unicodedata

from flask import Blueprint, abort, current_app, g, jsonify, request, session, url_for

from db import get_db
from push_service import (
    desativar_inscricao, disparar_push_enfermagem, enviar_push_teste,
    salvar_inscricao, validar_inscricao_payload, web_push_habilitado,
)
from ratelimit import permitido as rate_limit_permitido
from realtime import notificar_acesso, notificar_enfermagem, stream_sse
from timeutils import (
    agora, para_texto, limite_periodo, janela_comparativa_anterior,
    agrupar_por_dia, agrupar_por_hora, duracao_minutos,
    serie_periodo, inicio_janela_24h, validar_data_iso,
)

from enfermagem.acesso import (
    acesso_atual, expirar_leito, expirar_todos, inicio_janela_avaliacao, obter_token, proxima_meia_noite,
    status_leitos,
)
from enfermagem.auth import (
    acesso_paciente_requerido, andares_permitidos_sessao, andares_visiveis_sessao,
    login_requerido, permissao_configuracoes_requerida, pode_acessar_andar,
    pode_configurar_sessao,
)
from enfermagem.constants import (
    ANDARES, CATEGORIAS, CATEGORIA_OUTROS,
    leito_valido, categoria_valida, opcao_valida,
    gravidade_da_opcao, servico_hotelaria_da_opcao,
    STATUS_PENDENTE, STATUS_EM_ATENDIMENTO, STATUS_FINALIZADO,
)
from enfermagem.leitos import leito_ativo, listar_leitos, definir_status_leito
from enfermagem.models import ChamadoEnfermagem
from enfermagem.serializers import chamado_to_dict
from enfermagem.priority import calcular_prioridade, excedeu_sla, _tier, TEMPO_MINIMO_ATENDIMENTO_SEG

from hotelaria.models import STATUS_FINALIZADO as HOTELARIA_STATUS_FINALIZADO
from hotelaria.services import criar_chamado_hotelaria

api_bp = Blueprint("enfermagem_api", __name__, url_prefix="/api/enfermagem")

MAX_DETALHE = 280
MAX_COMENTARIO = 300
MAX_PROFISSIONAL = 120
LIMITE_SEGURANCA_LISTAGEM = 500
ORDEM_FAIXA = {"critica": 0, "media": 1, "baixa": 2}
_PONTUACAO_NOME_PERMITIDA = frozenset({"'", "’", "-", "."})
_CATEGORIAS_UNICODE_BLOQUEADAS = frozenset({"Cc", "Cf", "Cs", "Co", "Cn"})
_COLUNAS_TRANSICAO_PERMITIDAS = frozenset({
    "profissional_responsavel", "atribuido_por", "inicio_atendimento", "finalizado_em",
})


def validar_nome_profissional(valor_bruto):
    """Valida e normaliza o nome do profissional informado manualmente.

    Bloqueia caracteres de controle/invisíveis/BiDi (spoofing), URLs, HTML e
    dígitos (previne exposição acidental de CPF/telefone ao paciente — LGPD).
    """
    if not isinstance(valor_bruto, str):
        return None, "Informe o nome do profissional que irá atender o chamado."

    for ch in valor_bruto:
        if unicodedata.category(ch) in _CATEGORIAS_UNICODE_BLOQUEADAS:
            return None, "Nome do profissional contém caracteres inválidos."

    normalizado = " ".join(unicodedata.normalize("NFC", valor_bruto).split())
    if not normalizado:
        return None, "Informe o nome do profissional que irá atender o chamado."
    if len(normalizado) < 2:
        return None, "Informe um nome válido (mínimo de 2 caracteres)."
    if len(normalizado) > MAX_PROFISSIONAL:
        return None, f"Nome do profissional muito longo (máx. {MAX_PROFISSIONAL} caracteres)."

    letras = 0
    anterior_pontuacao = False
    for idx, ch in enumerate(normalizado):
        eh_letra = unicodedata.category(ch).startswith("L")
        if idx == 0 and not eh_letra:
            return None, "O nome do profissional deve começar com uma letra."
        if eh_letra:
            letras += 1
            anterior_pontuacao = False
        elif ch == " ":
            anterior_pontuacao = False
        elif ch in _PONTUACAO_NOME_PERMITIDA:
            if anterior_pontuacao:
                return None, "Use apenas letras e espaços no nome do profissional."
            anterior_pontuacao = True
        else:
            return None, "Use apenas letras e espaços no nome do profissional (sem números ou símbolos)."

    if letras < 2:
        return None, "Informe um nome válido (mínimo de 2 letras)."

    return normalizado, None


def _row_para_chamado(row):
    return ChamadoEnfermagem(row) if row is not None else None


def _buscar_ou_404(chamado_id):
    db = get_db()
    with db.cursor() as cursor:
        cursor.execute("SELECT * FROM enfermagem_chamados WHERE id = %s", (chamado_id,))
        row = cursor.fetchone()
    if row is None:
        abort(404, description="Chamado não encontrado.")
    return _row_para_chamado(row)


def _construir_filtros(args, ignorar_periodo=False):
    clausulas = []
    params = []

    status = args.get("status")
    andar = args.get("andar")
    leito = (args.get("leito") or "").strip()
    categoria = args.get("categoria")
    q = (args.get("q") or "").strip()

    if status:
        clausulas.append("status = %s")
        params.append(status)
    elif args.get("status_ativos"):
        clausulas.append(f"status IN ('{STATUS_PENDENTE}', '{STATUS_EM_ATENDIMENTO}')")
    andares_permitidos = andares_permitidos_sessao()
    if andares_permitidos is not None:
        if andar:
            if andar in andares_permitidos:
                clausulas.append("andar = %s")
                params.append(andar)
            else:
                clausulas.append("1 = 0")
        else:
            clausulas.append("andar = ANY(%s)")
            params.append(andares_permitidos)
    elif andar:
        clausulas.append("andar = %s")
        params.append(andar)
    if leito:
        clausulas.append("leito LIKE %s")
        params.append(f"%{leito}%")
    if categoria:
        clausulas.append("categoria = %s")
        params.append(categoria)
    if q:
        termo = f"%{q}%"
        clausulas.append("(leito LIKE %s OR categoria LIKE %s OR subcategoria LIKE %s OR detalhe LIKE %s)")
        params.extend([termo, termo, termo, termo])

    if not ignorar_periodo:
        periodo = args.get("periodo")
        data_inicio = validar_data_iso(args.get("data_inicio"))
        data_fim = validar_data_iso(args.get("data_fim"))
        if periodo:
            limite = limite_periodo(periodo)
            if limite is not None:
                clausulas.append("criado_em >= %s")
                params.append(para_texto(limite))
        if data_inicio:
            clausulas.append("criado_em >= %s")
            params.append(f"{data_inicio} 00:00:00")
        if data_fim:
            clausulas.append("criado_em <= %s")
            params.append(f"{data_fim} 23:59:59")

    return clausulas, params


def _serializar_lista(chamados):
    return [chamado_to_dict(c) for c in chamados]


def _preparar_lista(chamados, ordenar="prioridade"):
    pares = [(c, calcular_prioridade(c)) for c in chamados]

    if ordenar == "recentes":
        pares.sort(key=lambda par: par[0].criado_em, reverse=True)
    elif ordenar == "antigos":
        pares.sort(key=lambda par: par[0].criado_em)
    else:
        ativos = [par for par in pares if par[0].status != STATUS_FINALIZADO]
        finalizados = [par for par in pares if par[0].status == STATUS_FINALIZADO]
        ativos.sort(key=lambda par: (ORDEM_FAIXA.get(par[1]["tier"], len(ORDEM_FAIXA)), -par[1]["tempo_espera_min"]))
        finalizados.sort(key=lambda par: par[0].finalizado_em or par[0].criado_em, reverse=True)
        pares = ativos + finalizados

    resultado = []
    for chamado, prioridade in pares:
        d = chamado_to_dict(chamado, incluir_prioridade=False)
        d.update({
            "prioridade": prioridade["tier"],
            "prioridade_label": prioridade["tier_label"],
            "prioridade_emoji": prioridade["tier_emoji"],
            "prioridade_score": prioridade["score"],
            "tempo_espera_min": prioridade["tempo_espera_min"],
            "sla_min": prioridade["sla_min"],
            "acima_do_tempo_esperado": excedeu_sla(prioridade["tier"], prioridade["tempo_espera_min"]),
        })
        resultado.append(d)
    return resultado


def _chamado_ativo_no_leito(andar, leito):
    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            """SELECT * FROM enfermagem_chamados
               WHERE andar = %s AND leito = %s AND status IN (%s, %s)
               ORDER BY criado_em DESC LIMIT 1""",
            (andar, leito, STATUS_PENDENTE, STATUS_EM_ATENDIMENTO),
        )
        row = cursor.fetchone()
    return _row_para_chamado(row)


def _chamado_hotelaria_ativo_no_leito(andar, leito):
    """Pedido de Hotelaria ainda não finalizado deste leito — mesma regra
    "um chamado por vez" da Enfermagem, mas contada separadamente: o
    paciente pode ter UM chamado de Enfermagem e UM de Hotelaria abertos ao
    mesmo tempo. `andar IS NULL` cobre chamados antigos sem andar gravado."""
    with get_db().cursor() as cursor:
        cursor.execute(
            """SELECT id, status FROM hotelaria_chamados
               WHERE leito = %s AND (andar = %s OR andar IS NULL) AND status != %s
               ORDER BY criado_em DESC LIMIT 1""",
            (leito, andar, HOTELARIA_STATUS_FINALIZADO),
        )
        return cursor.fetchone()


def _avaliacoes_pendentes_no_leito(andar, leito):
    """Último chamado FINALIZADO e ainda NÃO avaliado de cada área deste
    leito (dentro da janela de `inicio_janela_avaliacao`). Antes de abrir um
    novo chamado na mesma área, o paciente precisa avaliar esse anterior."""
    db = get_db()
    desde = inicio_janela_avaliacao(andar, leito).isoformat(sep=" ", timespec="seconds")
    with db.cursor() as cursor:
        cursor.execute(
            """SELECT id FROM enfermagem_chamados
               WHERE andar = %s AND leito = %s AND status = %s AND avaliacao IS NULL AND finalizado_em >= %s
               ORDER BY finalizado_em DESC LIMIT 1""",
            (andar, leito, STATUS_FINALIZADO, desde),
        )
        enf = cursor.fetchone()
        cursor.execute(
            """SELECT c.id FROM hotelaria_chamados c
               LEFT JOIN hotelaria_avaliacoes a ON a.chamado_id = c.id
               WHERE c.leito = %s AND (c.andar = %s OR c.andar IS NULL) AND c.status = %s
                 AND a.id IS NULL AND c.finalizado_em >= %s
               ORDER BY c.finalizado_em DESC LIMIT 1""",
            (leito, andar, HOTELARIA_STATUS_FINALIZADO, desde),
        )
        hot = cursor.fetchone()
    return {
        "enfermagem": {"id": enf["id"]} if enf else None,
        "hotelaria": {"id": hot["id"]} if hot else None,
    }


def _resposta_avaliacao_pendente(area, pendente):
    return jsonify({
        "erro": "Avalie seu último atendimento antes de abrir um novo chamado.",
        "avaliacao_pendente": True,
        "area": area,
        "chamado_id": pendente["id"],
    }), 409


@api_bp.route("/paciente/chamados-ativos", methods=["GET"])
@acesso_paciente_requerido
def chamados_ativos_paciente():
    """Tela inicial do paciente (Enfermagem / Hotelaria): diz se o leito
    liberado pelo QR Code já tem um chamado em andamento em cada área — o
    cartão daquela área fica cinza e passa a levar ao acompanhamento."""
    andar, leito = g.acesso_paciente["andar"], g.acesso_paciente["leito"]
    enf = _chamado_ativo_no_leito(andar, leito)
    hot = _chamado_hotelaria_ativo_no_leito(andar, leito)
    resposta = jsonify({
        "enfermagem": {"id": enf.id, "status": enf.status} if enf else None,
        "hotelaria": {"id": hot["id"], "status": hot["status"]} if hot else None,
        "avaliacao_pendente": _avaliacoes_pendentes_no_leito(andar, leito),
    })
    resposta.headers["Cache-Control"] = "no-store"
    return resposta


@api_bp.route("/chamados", methods=["POST"])
@acesso_paciente_requerido
def criar_chamado():
    dados = request.get_json(silent=True) or {}

    andar = (dados.get("andar") or "").strip()
    leito = (dados.get("leito") or "").strip()
    categoria = (dados.get("categoria") or "").strip()
    subcategoria = (dados.get("subcategoria") or "").strip()
    detalhe = (dados.get("detalhe") or "").strip() or None

    if not leito_valido(andar, leito):
        return jsonify({"erro": "Andar ou leito inválido."}), 400
    if (andar, leito) != (g.acesso_paciente["andar"], g.acesso_paciente["leito"]):
        return jsonify({"erro": "Escaneie o QR Code do seu leito para abrir um chamado."}), 403
    if not leito_ativo(andar, leito):
        return jsonify({"erro": "Este leito está desativado no momento."}), 400
    if not categoria_valida(categoria):
        return jsonify({"erro": "Categoria inválida."}), 400
    if not opcao_valida(categoria, subcategoria):
        return jsonify({"erro": "Opção selecionada é inválida para esta categoria."}), 400
    if detalhe and len(detalhe) > MAX_DETALHE:
        return jsonify({"erro": f"Detalhe muito longo (máx. {MAX_DETALHE} caracteres)."}), 400

    if categoria == CATEGORIA_OUTROS:
        servico = servico_hotelaria_da_opcao(subcategoria)
        if not servico:
            return jsonify({"erro": "Não foi possível encaminhar esta solicitação."}), 400

        # O andar/leito e a origem ("enfermagem") já vão como campos próprios
        # para `criar_chamado_hotelaria` — não precisam ser repetidos dentro
        # do texto da descrição, que fica só com a solicitação em si.
        # Já existe um pedido de Hotelaria em andamento neste leito: não abre
        # um segundo — devolve o que já está aberto (o cartão Hotelaria fica
        # cinza na tela inicial enquanto isso).
        ativo_hotelaria = _chamado_hotelaria_ativo_no_leito(andar, leito)
        if ativo_hotelaria is not None:
            return jsonify({
                "encaminhado_hotelaria": True,
                "duplicado": True,
                "hotelaria_chamado_id": ativo_hotelaria["id"],
                "leito": leito,
            }), 200

        pendente = _avaliacoes_pendentes_no_leito(andar, leito)["hotelaria"]
        if pendente is not None:
            return _resposta_avaliacao_pendente("hotelaria", pendente)

        descricao = subcategoria
        if detalhe:
            descricao += f" — {detalhe}"

        chamado_hotelaria = criar_chamado_hotelaria(leito, servico, descricao, origem="enfermagem", andar=andar)
        return jsonify({
            "encaminhado_hotelaria": True,
            "hotelaria_chamado_id": chamado_hotelaria["id"],
            "leito": leito,
            "servico": servico,
            "servico_nome": chamado_hotelaria["servico_nome"],
        }), 201

    chamado_ativo = _chamado_ativo_no_leito(andar, leito)
    if chamado_ativo is not None:
        payload = _payload_para_paciente(chamado_to_dict(chamado_ativo))
        payload["encaminhado_hotelaria"] = False
        payload["duplicado"] = True
        return jsonify(payload), 200

    pendente = _avaliacoes_pendentes_no_leito(andar, leito)["enfermagem"]
    if pendente is not None:
        return _resposta_avaliacao_pendente("enfermagem", pendente)

    gravidade = gravidade_da_opcao(categoria, subcategoria)
    texto_agora = para_texto(agora())

    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            """INSERT INTO enfermagem_chamados
               (andar, leito, categoria, subcategoria, detalhe, gravidade_base, status, criado_em)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING id
               """,
            (andar, leito, categoria, subcategoria, detalhe, gravidade, STATUS_PENDENTE, texto_agora),
        )
        chamado_id = cursor.fetchone()["id"]
    db.commit()

    chamado = _buscar_ou_404(chamado_id)
    notificar_enfermagem("criado", chamado_id=chamado_id, andar=chamado.andar)
    dados_chamado = chamado_to_dict(chamado)
    disparar_push_enfermagem(current_app._get_current_object(), dados_chamado)
    payload = _payload_para_paciente(dados_chamado)
    payload["encaminhado_hotelaria"] = False
    return jsonify(payload), 201


@api_bp.route("/chamados", methods=["GET"])
@login_requerido
def listar_chamados():
    db = get_db()
    clausulas, params = _construir_filtros(request.args)
    sql_base = "SELECT * FROM enfermagem_chamados"
    if clausulas:
        sql_base += " WHERE " + " AND ".join(clausulas)

    ordenar = request.args.get("ordenar", "prioridade")
    prioridade = request.args.get("prioridade")
    limite = request.args.get("limite", type=int)
    offset = request.args.get("offset", type=int) or 0

    with db.cursor() as cursor:
        if prioridade:
            cursor.execute(sql_base + " ORDER BY criado_em DESC LIMIT %s", params + [LIMITE_SEGURANCA_LISTAGEM])
            linhas = cursor.fetchall()
            chamados = [_row_para_chamado(r) for r in linhas]
            serializados = [c for c in _preparar_lista(chamados, ordenar) if c["prioridade"] == prioridade]
            total = len(serializados)
            if limite:
                serializados = serializados[offset:offset + limite]
        else:
            cursor.execute(f"SELECT COUNT(*) AS total FROM ({sql_base}) AS contagem", params)
            total = cursor.fetchone()["total"]
            limite_sql = limite or LIMITE_SEGURANCA_LISTAGEM
            cursor.execute(
                sql_base + " ORDER BY criado_em DESC LIMIT %s OFFSET %s", params + [limite_sql, offset]
            )
            linhas = cursor.fetchall()
            chamados = [_row_para_chamado(r) for r in linhas]
            serializados = _preparar_lista(chamados, ordenar)

    resposta = jsonify(serializados)
    resposta.headers["X-Total-Count"] = str(total)
    return resposta


def _payload_para_paciente(payload):
    """Remove o nome completo do profissional e dados internos de auditoria em
    respostas voltadas ao paciente, mantendo apenas Primeiro nome + inicial
    (`profissional_paciente`)."""
    copia = dict(payload)
    copia.pop("profissional_responsavel", None)
    copia.pop("atribuido_por", None)
    return copia


def _paciente_dono(andar, leito):
    acesso = acesso_atual()
    if acesso is None:
        return False
    return (acesso["andar"], acesso["leito"]) == (andar, leito)


@api_bp.route("/chamados/<int:chamado_id>", methods=["GET"])
def detalhe_chamado(chamado_id):
    chamado = _buscar_ou_404(chamado_id)
    if session.get("enfermagem_logado"):
        if pode_acessar_andar(chamado.andar):
            return jsonify(chamado_to_dict(chamado))
        if not _paciente_dono(chamado.andar, chamado.leito):
            return jsonify({"erro": "Sem permissão para visualizar chamados deste andar."}), 403
        return jsonify(_payload_para_paciente(chamado_to_dict(chamado)))

    if not _paciente_dono(chamado.andar, chamado.leito):
        return jsonify({
            "erro": "Acesso restrito ao leito deste chamado.",
            "acesso_expirado": acesso_atual() is None,
        }), 403
    return jsonify(_payload_para_paciente(chamado_to_dict(chamado)))


def _transicao_atomica(chamado_id, status_esperado, novo_status, campos_extra):
    db = get_db()
    colunas = ["status = %s"]
    valores = [novo_status]
    for coluna, valor in campos_extra.items():
        if coluna not in _COLUNAS_TRANSICAO_PERMITIDAS:
            raise ValueError(f"Coluna não permitida em transição: {coluna!r}")
        colunas.append(f"{coluna} = %s")
        valores.append(valor)
    valores.extend([chamado_id, status_esperado])

    sql = f"UPDATE enfermagem_chamados SET {', '.join(colunas)} WHERE id = %s AND status = %s"
    with db.cursor() as cursor:
        cursor.execute(sql, valores)
        rowcount = cursor.rowcount
    db.commit()
    return rowcount > 0


@api_bp.route("/chamados/<int:chamado_id>/assumir", methods=["POST"])
@login_requerido
def assumir_chamado(chamado_id):
    chamado = _buscar_ou_404(chamado_id)
    if not pode_acessar_andar(chamado.andar):
        return jsonify({"erro": "Sem permissão para operar chamados deste andar."}), 403
    if chamado.status != STATUS_PENDENTE:
        return jsonify({"erro": "Este chamado já foi assumido por outro profissional ou não está mais pendente."}), 409

    dados = request.get_json(silent=True)
    if not isinstance(dados, dict):
        dados = {}

    profissional, erro_nome = validar_nome_profissional(dados.get("profissional_responsavel"))
    if erro_nome:
        return jsonify({"erro": erro_nome}), 400

    operador = (session.get("enfermagem_usuario") or "Equipe de Enfermagem").strip() or "Equipe de Enfermagem"

    ok = _transicao_atomica(
        chamado_id, STATUS_PENDENTE, STATUS_EM_ATENDIMENTO,
        {
            "profissional_responsavel": profissional,
            "atribuido_por": operador,
            "inicio_atendimento": para_texto(agora()),
        },
    )
    if not ok:
        return jsonify({"erro": "Este chamado já foi assumido por outro profissional."}), 409

    current_app.logger.info(
        "AUDITORIA enfermagem_assumir chamado_id=%s andar=%r leito=%r profissional=%r atribuido_por=%r origem=%r ip=%s",
        chamado_id,
        chamado.andar,
        chamado.leito,
        profissional,
        operador,
        session.get("enfermagem_auth_origem", "local"),
        request.remote_addr or "",
    )

    chamado = _buscar_ou_404(chamado_id)
    notificar_enfermagem("assumido", chamado_id=chamado_id, andar=chamado.andar)
    return jsonify(chamado_to_dict(chamado))


@api_bp.route("/chamados/<int:chamado_id>/finalizar", methods=["POST"])
@login_requerido
def finalizar_chamado(chamado_id):
    chamado = _buscar_ou_404(chamado_id)
    if not pode_acessar_andar(chamado.andar):
        return jsonify({"erro": "Sem permissão para operar chamados deste andar."}), 403
    if chamado.status != STATUS_EM_ATENDIMENTO:
        return jsonify({"erro": "O chamado precisa estar em atendimento antes de ser finalizado."}), 409

    restante = chamado.segundos_ate_poder_finalizar()
    if restante > 0:
        return jsonify({
            "erro": f"O atendimento precisa durar pelo menos 2 minutos. Aguarde mais {restante}s para finalizar.",
            "segundos_restantes": restante,
        }), 409

    ok = _transicao_atomica(
        chamado_id, STATUS_EM_ATENDIMENTO, STATUS_FINALIZADO,
        {"finalizado_em": para_texto(agora())},
    )
    if not ok:
        return jsonify({"erro": "Não foi possível finalizar o atendimento agora."}), 409

    current_app.logger.info(
        "AUDITORIA enfermagem_finalizar chamado_id=%s andar=%r leito=%r profissional=%r finalizado_por=%r ip=%s",
        chamado_id,
        chamado.andar,
        chamado.leito,
        chamado.profissional_responsavel,
        session.get("enfermagem_usuario") or "Equipe de Enfermagem",
        request.remote_addr or "",
    )

    chamado = _buscar_ou_404(chamado_id)
    notificar_enfermagem("finalizado", chamado_id=chamado_id, andar=chamado.andar)
    return jsonify(chamado_to_dict(chamado))


@api_bp.route("/chamados/<int:chamado_id>/avaliar", methods=["POST"])
@acesso_paciente_requerido
def avaliar_chamado(chamado_id):
    chamado = _buscar_ou_404(chamado_id)
    if (chamado.andar, chamado.leito) != (g.acesso_paciente["andar"], g.acesso_paciente["leito"]):
        return jsonify({"erro": "Este chamado pertence a outro leito."}), 403
    if chamado.status != STATUS_FINALIZADO:
        return jsonify({"erro": "Só é possível avaliar um chamado já finalizado."}), 409
    if chamado.avaliacao is not None:
        return jsonify({"erro": "Este chamado já foi avaliado."}), 409

    dados = request.get_json(silent=True) or {}
    try:
        nota = int(dados.get("avaliacao"))
    except (TypeError, ValueError):
        return jsonify({"erro": "Avaliação inválida."}), 400
    if nota < 1 or nota > 5:
        return jsonify({"erro": "A avaliação deve ser de 1 a 5 estrelas."}), 400

    comentario = (dados.get("comentario") or "").strip() or None
    if comentario and len(comentario) > MAX_COMENTARIO:
        return jsonify({"erro": f"Comentário muito longo (máx. {MAX_COMENTARIO} caracteres)."}), 400

    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            "UPDATE enfermagem_chamados SET avaliacao = %s, comentario_avaliacao = %s "
            "WHERE id = %s AND status = 'finalizado' AND avaliacao IS NULL",
            (nota, comentario, chamado_id),
        )
        rowcount = cursor.rowcount
    db.commit()
    if rowcount == 0:
        return jsonify({"erro": "Este chamado já foi avaliado."}), 409

    chamado = _buscar_ou_404(chamado_id)
    notificar_enfermagem("avaliado", chamado_id=chamado_id, andar=chamado.andar)
    return jsonify(_payload_para_paciente(chamado_to_dict(chamado)))


@api_bp.route("/tv", methods=["GET"])
@login_requerido
def dashboard_tv():
    db = get_db()
    hoje = agora().replace(hour=0, minute=0, second=0, microsecond=0)
    hoje_texto = para_texto(hoje)

    andares_permitidos = andares_permitidos_sessao()
    filtro_andar_sql = " AND andar = ANY(%s)" if andares_permitidos is not None else ""
    filtro_andar_param = (andares_permitidos,) if andares_permitidos is not None else ()

    with db.cursor() as cursor:
        cursor.execute(
            "SELECT * FROM enfermagem_chamados WHERE status IN ('pendente', 'em_atendimento')" + filtro_andar_sql,
            filtro_andar_param,
        )
        linhas_ativas = cursor.fetchall()

        cursor.execute(
            "SELECT * FROM enfermagem_chamados WHERE status = 'finalizado' AND finalizado_em >= %s"
            + filtro_andar_sql
            + " ORDER BY finalizado_em DESC LIMIT 8",
            (hoje_texto,) + filtro_andar_param,
        )
        linhas_finalizados = cursor.fetchall()

        cursor.execute(
            "SELECT COUNT(*) AS total FROM enfermagem_chamados WHERE criado_em >= %s" + filtro_andar_sql,
            (hoje_texto,) + filtro_andar_param,
        )
        total_hoje = cursor.fetchone()["total"]

        cursor.execute(
            "SELECT COUNT(*) AS total FROM enfermagem_chamados WHERE status = 'finalizado' AND finalizado_em >= %s"
            + filtro_andar_sql,
            (hoje_texto,) + filtro_andar_param,
        )
        total_finalizados_hoje = cursor.fetchone()["total"]

    ativos = [_row_para_chamado(r) for r in linhas_ativas]
    fila = _preparar_lista(ativos)
    finalizados_hoje = [_row_para_chamado(r) for r in linhas_finalizados]
    ultimos_finalizados = _preparar_lista(finalizados_hoje)

    contagem_prioridade = {"critica": 0, "media": 0, "baixa": 0}
    for c in fila:
        contagem_prioridade[c["prioridade"]] = contagem_prioridade.get(c["prioridade"], 0) + 1

    atrasados = [c for c in fila if c["acima_do_tempo_esperado"]]

    return jsonify({
        "atualizado_em": agora().strftime("%H:%M:%S"),
        "fila": fila,
        "ultimos_finalizados": ultimos_finalizados,
        "contadores": {
            "pendentes": sum(1 for c in fila if c["status"] == STATUS_PENDENTE),
            "em_atendimento": sum(1 for c in fila if c["status"] == STATUS_EM_ATENDIMENTO),
            "criticos": contagem_prioridade["critica"],
            "atrasados": len(atrasados),
            "total_hoje": total_hoje,
            "finalizados_hoje": total_finalizados_hoje,
        },
        "por_prioridade": contagem_prioridade,
        "atencao_imediata": [c for c in fila if c["prioridade"] == "critica" or c["acima_do_tempo_esperado"]][:6],
    })


def _serie_periodo(db, args, chamados):
    datas_24h = []
    if args.get("periodo") == "hoje":
        clausulas, params = _construir_filtros(args, ignorar_periodo=True)
        clausulas.append("criado_em >= %s")
        params.append(para_texto(inicio_janela_24h()))
        prioridade = args.get("prioridade")
        with db.cursor() as cursor:
            cursor.execute(
                "SELECT criado_em, gravidade_base, categoria FROM enfermagem_chamados WHERE " + " AND ".join(clausulas),
                params,
            )
            linhas = cursor.fetchall()

        for r in linhas:
            if prioridade and _tier(r["gravidade_base"], r["categoria"]) != prioridade:
                continue
            datas_24h.append(datetime.fromisoformat(r["criado_em"]))
    return serie_periodo(
        args.get("periodo"), [c.criado_em for c in chamados], datas_24h,
        (args.get("data_inicio") or "").strip(), (args.get("data_fim") or "").strip(),
    )


@api_bp.route("/metricas", methods=["GET"])
@login_requerido
def metricas():
    db = get_db()
    clausulas, params = _construir_filtros(request.args)
    sql = "SELECT * FROM enfermagem_chamados"
    if clausulas:
        sql += " WHERE " + " AND ".join(clausulas)

    with db.cursor() as cursor:
        cursor.execute(sql, params)
        linhas = cursor.fetchall()

    chamados = [_row_para_chamado(r) for r in linhas]
    serializados = _serializar_lista(chamados)

    prioridade = request.args.get("prioridade")
    if prioridade:
        serializados = [c for c in serializados if c["prioridade"] == prioridade]
        ids_mantidos = {s["id"] for s in serializados}
        chamados = [c for c in chamados if c.id in ids_mantidos]

    total = len(serializados)

    def conta(status):
        return sum(1 for c in serializados if c["status"] == status)

    pendentes = conta(STATUS_PENDENTE)
    em_atendimento = conta(STATUS_EM_ATENDIMENTO)
    finalizados = conta(STATUS_FINALIZADO)

    tempos_atendimento = [c["tempo_atendimento_min"] for c in serializados if c["tempo_atendimento_min"] is not None]
    tempos_espera = [c["tempo_espera_min"] for c in serializados if c["status"] != STATUS_PENDENTE]
    avaliacoes = [c["avaliacao"] for c in serializados if c["avaliacao"] is not None]

    def media(lista):
        return round(sum(lista) / len(lista), 1) if lista else None

    por_categoria = {}
    por_prioridade = {"critica": 0, "media": 0, "baixa": 0}
    por_andar = {}
    for c in serializados:
        por_categoria[c["categoria"]] = por_categoria.get(c["categoria"], 0) + 1
        por_prioridade[c["prioridade"]] = por_prioridade.get(c["prioridade"], 0) + 1
        por_andar[c["andar"]] = por_andar.get(c["andar"], 0) + 1

    andares_visiveis = andares_visiveis_sessao()
    por_andar_prioridade = {
        nome: {"critica": 0, "media": 0, "baixa": 0}
        for nome in andares_visiveis if not request.args.get("andar") or nome == request.args.get("andar")
    }
    for c in serializados:
        faixas = por_andar_prioridade.setdefault(c["andar"], {"critica": 0, "media": 0, "baixa": 0})
        faixas[c["prioridade"]] = faixas.get(c["prioridade"], 0) + 1

    por_dia = agrupar_por_dia(c.criado_em for c in chamados)
    por_hora = agrupar_por_hora(c.criado_em for c in chamados)

    pendentes_agora = [c for c in chamados if c.status == STATUS_PENDENTE]
    mais_antigo_pendente = None
    if pendentes_agora:
        c = min(pendentes_agora, key=lambda x: x.criado_em)
        mais_antigo_pendente = {
            "id": c.id,
            "leito": c.leito,
            "andar": c.andar,
            "tempo_espera_min": duracao_minutos(c.criado_em, agora()),
        }

    comparativo = None
    periodo = request.args.get("periodo")
    janela_anterior = janela_comparativa_anterior(periodo) if periodo else None
    if janela_anterior is not None:
        inicio_anterior, fim_anterior = janela_anterior
        clausulas_ant, params_ant = _construir_filtros(request.args, ignorar_periodo=True)
        clausulas_ant = clausulas_ant + ["criado_em >= %s", "criado_em < %s"]
        params_ant = params_ant + [para_texto(inicio_anterior), para_texto(fim_anterior)]
        with db.cursor() as cursor:
            cursor.execute(
                "SELECT COUNT(*) AS total FROM enfermagem_chamados WHERE " + " AND ".join(clausulas_ant), params_ant
            )
            total_anterior = cursor.fetchone()["total"]
        if total_anterior > 0:
            delta_percentual = round(((total - total_anterior) / total_anterior) * 100, 1)
        else:
            delta_percentual = 100.0 if total > 0 else 0.0
        comparativo = {"total_anterior": total_anterior, "delta_percentual": delta_percentual}

    return jsonify({
        "total": total,
        "pendentes": pendentes,
        "em_atendimento": em_atendimento,
        "finalizados": finalizados,
        "taxa_finalizacao": round((finalizados / total) * 100, 1) if total else None,
        "criticos_ativos": sum(1 for c in serializados if c["status"] != STATUS_FINALIZADO and c["prioridade"] == "critica"),
        "acima_do_tempo_esperado": sum(1 for c in serializados if c["acima_do_tempo_esperado"]),
        "mais_antigo_pendente": mais_antigo_pendente,
        "tempo_medio_atendimento_min": media(tempos_atendimento),
        "tempo_medio_espera_min": media(tempos_espera),
        "avaliacao_media": media(avaliacoes),
        "total_avaliacoes": len(avaliacoes),
        "por_categoria": por_categoria,
        "por_prioridade": por_prioridade,
        "por_andar": por_andar,
        "por_andar_prioridade": por_andar_prioridade,
        "por_dia": por_dia,
        "por_hora": por_hora,
        "serie_periodo": _serie_periodo(db, request.args, chamados),
        "comparativo_periodo_anterior": comparativo,
    })


@api_bp.route("/opcoes", methods=["GET"])
def opcoes():
    categorias_json = {
        nome: {
            "cor": dados["cor"],
            "icone": dados["icone"],
            "descricao": dados["descricao"],
            "opcoes": [texto for texto, _peso in dados["opcoes"]],
        }
        for nome, dados in CATEGORIAS.items()
    }
    return jsonify({"andares": ANDARES, "categorias": categorias_json})


@api_bp.route("/leitos", methods=["GET"])
@permissao_configuracoes_requerida
def listar_leitos_admin():
    return jsonify({"andares": listar_leitos()})


@api_bp.route("/leitos/status", methods=["POST"])
@permissao_configuracoes_requerida
def definir_status_leito_admin():
    dados = request.get_json(silent=True) or {}
    andar = (dados.get("andar") or "").strip()
    leito = (dados.get("leito") or "").strip()
    ativo = bool(dados.get("ativo"))

    if not definir_status_leito(andar, leito, ativo):
        return jsonify({"erro": "Andar ou leito inválido."}), 400
    notificar_acesso("leito_status", andar=andar, leito=leito)
    return jsonify({"andar": andar, "leito": leito, "ativo": ativo})


def _url_acesso_paciente(token, andar=None, leito=None):
    params = {"acesso": token}
    if andar and leito:
        params.update(andar=andar, leito=leito)
    return url_for("enfermagem_pages.paciente_inicio", _external=True, **params)


@api_bp.route("/acesso", methods=["GET"])
@permissao_configuracoes_requerida
def acesso_paciente_info():
    andar = (request.args.get("andar") or "").strip()
    leito = (request.args.get("leito") or "").strip()
    if andar and leito and not leito_valido(andar, leito):
        return jsonify({"erro": "Andar ou leito inválido."}), 400
    return jsonify({"url": _url_acesso_paciente(obter_token(), andar or None, leito or None)})


@api_bp.route("/acesso/status", methods=["GET"])
def acesso_paciente_status():
    acesso = acesso_atual()
    if acesso is None:
        resposta = jsonify({"valido": False})
    else:
        restantes = max(0, int((acesso["expira_em"] - agora()).total_seconds()))
        resposta = jsonify({"valido": True, "segundos_restantes": restantes})
    resposta.headers["Cache-Control"] = "no-store"
    return resposta


@api_bp.route("/acesso/leitos", methods=["GET"])
@permissao_configuracoes_requerida
def acesso_leitos():
    liberados = status_leitos()
    andares = [
        {
            "andar": grupo["andar"],
            "andar_label": grupo["andar_label"],
            "leitos": [
                {"leito": l["leito"], "ativo": l["ativo"], "liberado_desde": liberados.get((grupo["andar"], l["leito"]))}
                for l in grupo["leitos"]
            ],
        }
        for grupo in listar_leitos()
    ]
    restantes = max(0, int((proxima_meia_noite() - agora()).total_seconds()))
    return jsonify({"andares": andares, "segundos_ate_reset": restantes})


@api_bp.route("/acesso/expirar", methods=["POST"])
@permissao_configuracoes_requerida
def expirar_acesso_leito():
    dados = request.get_json(silent=True) or {}
    andar = (dados.get("andar") or "").strip()
    leito = (dados.get("leito") or "").strip()
    if not expirar_leito(andar, leito):
        return jsonify({"erro": "Andar ou leito inválido."}), 400
    notificar_acesso("expirado", andar=andar, leito=leito)
    return jsonify({"andar": andar, "leito": leito, "expirado": True})


@api_bp.route("/acesso/expirar-todos", methods=["POST"])
@permissao_configuracoes_requerida
def expirar_acesso_todos():
    expirar_todos()
    notificar_acesso("expirado_todos", todos=True)
    return jsonify({"expirado": True})


# ---------------------------------------------------------------------------
# Streams SSE (Server-Sent Events) — tempo real orientado a eventos
# ---------------------------------------------------------------------------
@api_bp.route("/eventos", methods=["GET"])
@login_requerido
def eventos_enfermagem():
    andares_permitidos = andares_permitidos_sessao()
    incluir_acesso = request.args.get("incluir_acesso") == "1" and pode_configurar_sessao()
    canais = ["enfermagem"] + (["enfermagem:acesso"] if incluir_acesso else [])

    def filtro(evento, dados):
        if evento == "acesso":
            return incluir_acesso
        if andares_permitidos is None:
            return True
        andar = dados.get("andar")
        return andar is None or andar in andares_permitidos

    return stream_sse(canais, filtro=filtro)


@api_bp.route("/chamados/<int:chamado_id>/eventos", methods=["GET"])
def eventos_chamado_enfermagem(chamado_id):
    chamado = _buscar_ou_404(chamado_id)
    autorizado_equipe = session.get("enfermagem_logado") and pode_acessar_andar(chamado.andar)
    if not autorizado_equipe and not _paciente_dono(chamado.andar, chamado.leito):
        return jsonify({"erro": "Sem permissão para acompanhar este chamado."}), 403
    return stream_sse([f"enfermagem:chamado:{chamado_id}"])


@api_bp.route("/acesso/eventos", methods=["GET"])
def eventos_acesso_paciente():
    acesso = acesso_atual()
    if acesso is None:
        return jsonify({"erro": "Acesso expirado.", "acesso_expirado": True}), 403
    andar_pac, leito_pac = acesso["andar"], acesso["leito"]

    def filtro(_evento, dados):
        if dados.get("todos"):
            return True
        return dados.get("andar") == andar_pac and dados.get("leito") == leito_pac

    return stream_sse(["enfermagem:acesso"], filtro=filtro)


# ---------------------------------------------------------------------------
# Notificações Web Push (Enfermagem)
# ---------------------------------------------------------------------------
@api_bp.route("/push/config", methods=["GET"])
@login_requerido
def push_config_enfermagem():
    habilitado = web_push_habilitado(current_app.config)
    resposta = jsonify({
        "habilitado": habilitado,
        "vapid_public_key": current_app.config.get("VAPID_PUBLIC_KEY") if habilitado else None,
    })
    resposta.headers["Cache-Control"] = "no-store"
    return resposta


@api_bp.route("/push/inscrever", methods=["POST"])
@login_requerido
def push_inscrever_enfermagem():
    if not web_push_habilitado(current_app.config):
        return jsonify({"erro": "Notificações Web Push não estão habilitadas no servidor."}), 503
    usuario = session.get("enfermagem_usuario") or "Equipe de Enfermagem"
    chave_rl = f"push_inscrever:enfermagem:{request.remote_addr or ''}:{usuario.lower()}"
    if not rate_limit_permitido(chave_rl, max_tentativas=20, janela_segundos=60):
        return jsonify({"erro": "Muitas tentativas de inscrição. Aguarde um momento."}), 429
    dados = request.get_json(silent=True)
    inscricao, erro = validar_inscricao_payload(dados)
    if erro:
        return jsonify({"erro": erro}), 400
    andares_permitidos = andares_permitidos_sessao()
    salvar_inscricao("enfermagem", usuario, andares_permitidos, inscricao)
    return jsonify({"inscrito": True}), 201


@api_bp.route("/push/desinscrever", methods=["POST"])
@login_requerido
def push_desinscrever_enfermagem():
    dados = request.get_json(silent=True)
    endpoint = dados.get("endpoint") if isinstance(dados, dict) else None
    usuario = session.get("enfermagem_usuario") or "Equipe de Enfermagem"
    desativar_inscricao("enfermagem", usuario, endpoint)
    return jsonify({"inscrito": False})


@api_bp.route("/push/testar", methods=["POST"])
@login_requerido
def push_testar_enfermagem():
    usuario = session.get("enfermagem_usuario") or "Equipe de Enfermagem"
    chave_rl = f"push_teste:enfermagem:{request.remote_addr or ''}:{usuario.lower()}"
    if not rate_limit_permitido(chave_rl, max_tentativas=5, janela_segundos=60):
        return jsonify({"erro": "Aguarde um minuto antes de enviar mais testes de notificação."}), 429
    dados = request.get_json(silent=True)
    endpoint = dados.get("endpoint") if isinstance(dados, dict) else None
    ok, erro = enviar_push_teste(current_app._get_current_object(), "enfermagem", usuario, endpoint)
    if not ok:
        return jsonify({"erro": erro}), 400
    return jsonify({"enviado": True})