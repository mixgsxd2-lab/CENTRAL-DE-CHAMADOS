(function () {
  "use strict";

  const D = HRGDashboard;
  const escapeHtml = HRG.escapeHtml;
  const formatarMinutos = HRG.formatarMinutos;

  const CORES_STATUS = {
    pendente: "#d97706",
    em_andamento: "#5c8fc4",
    finalizado: "#2e9e6d",
  };

  const FAIXAS_STATUS = [
    { chave: "pendente", rotulo: "Pendente", cor: CORES_STATUS.pendente },
    { chave: "em_andamento", rotulo: "Em andamento", cor: CORES_STATUS.em_andamento },
    { chave: "finalizado", rotulo: "Finalizado", cor: CORES_STATUS.finalizado },
  ];

  const META_SERVICO = {
    "Hotelaria": { icone: "🛏️", tom: "roxo", cor: "#7c3aed", dica: "Acomodação, enxoval de quarto e equipamentos" },
    "Nutrição": { icone: "🍽️", tom: "alerta", cor: "#d97706", dica: "Refeições, lanches e dietas" },
    "Lavanderia": { icone: "🧺", tom: "azul", cor: "#5c8fc4", dica: "Lençóis, travesseiros e toalhas" },
    "Manutenção": { icone: "🔧", tom: "critica", cor: "#d9483b", dica: "Climatização, elétrica e hidráulica" },
    "Higienização": { icone: "🧹", tom: "sucesso", cor: "#2e9e6d", dica: "Limpeza de quarto/banheiro e reposição" },
  };

  const ICONE_RELOGIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';
  const ICONE_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  const ICONE_ESTRELA = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

  const filtros = { periodo: "30dias" };
  let ultimoPayload = null;

  const pulsoEl = document.getElementById("pulsoOperacional");
  const cardHero = document.getElementById("cardHero");
  const cardDonut = document.getElementById("cardDonut");
  const cardKpiSla = document.getElementById("cardKpiSla");
  const cardVolume = document.getElementById("cardVolume");
  const cardKpiAvaliacao = document.getElementById("cardKpiAvaliacao");
  const legendaInsights = document.getElementById("legendaInsights");
  const conteudoInsights = document.getElementById("conteudoInsights");

  const filtroBusca = document.getElementById("filtroBusca");
  const filtroServico = document.getElementById("filtroServico");
  const filtroStatus = document.getElementById("filtroStatus");
  const filtroAndar = document.getElementById("filtroAndar");
  const filtroDataInicio = document.getElementById("filtroDataInicio");
  const filtroDataFim = document.getElementById("filtroDataFim");
  const filtrosAtivosEl = document.getElementById("filtrosAtivos");

  D.ligarPainelFiltros(document.getElementById("botaoFiltrosAvancados"), document.getElementById("painelFiltrosAvancados"));
  const abas = D.ligarAbas(document.getElementById("abasInsights"), () => {
    if (ultimoPayload) renderAbaInsights(ultimoPayload);
  });

  const TODOS_OS_CAMPOS = [filtroBusca, filtroServico, filtroStatus, filtroAndar, filtroDataInicio, filtroDataFim];

  function textoPeriodoAtivo() {
    const mapa = { hoje: "Hoje", "7dias": "Últimos 7 dias", "30dias": "Últimos 30 dias" };
    return mapa[filtros.periodo] || "Todo o histórico";
  }

  function renderPulso(d) {
    if (!pulsoEl) return;
    if (d.pendentes > 0 && d.mais_antigo_pendente) {
      const atrasado = d.meta_espera_min && d.mais_antigo_pendente.tempo_espera_min > d.meta_espera_min;
      pulsoEl.innerHTML = `<span class="dash-pulso-chip ${atrasado ? "critico" : "atencao"}"><i class="dash-pulso-ponto"></i>${D.plural(d.pendentes, "pendente", "pendentes")} · maior espera: Leito ${escapeHtml(d.mais_antigo_pendente.leito)} (${formatarMinutos(d.mais_antigo_pendente.tempo_espera_min)})</span>`;
    } else if (d.andamento > 0) {
      pulsoEl.innerHTML = `<span class="dash-pulso-chip ok"><i class="dash-pulso-ponto"></i>${D.plural(d.andamento, "pedido em andamento", "pedidos em andamento")} · sem fila pendente</span>`;
    } else {
      pulsoEl.innerHTML = `<span class="dash-pulso-chip ok"><i class="dash-pulso-ponto"></i>Operação em dia · sem pedidos pendentes</span>`;
    }
  }

  function renderDashboard(d) {
    renderPulso(d);

    // 1. Hero Card
    D.renderHeroCard(cardHero, {
      titulo: "Total de solicitações",
      valor: d.total,
      subtitulo: textoPeriodoAtivo(),
      comparativo: d.comparativo_periodo_anterior,
      pontos: (d.serie_periodo && d.serie_periodo.pontos) || [],
      tema: "hotelaria",
      rodape: [
        { rotulo: "Pendentes", percentual: D.percentualInt(d.pendentes, d.total), total: d.pendentes },
        { rotulo: "Andamento", percentual: D.percentualInt(d.andamento, d.total), total: d.andamento },
        { rotulo: "Finalizados", percentual: D.percentualInt(d.finalizados, d.total), total: d.finalizados },
      ],
    });

    // 2. Donut Card (Status + taxa de resolução)
    const porStatus = d.por_status || {};
    const taxaTexto = d.taxa_finalizacao != null ? `${Math.round(d.taxa_finalizacao)}%` : "—";
    D.renderDonutCard(cardDonut, {
      titulo: "Status dos pedidos",
      valorDestaque: taxaTexto,
      subtitulo: d.taxa_finalizacao != null ? "Taxa de resolução no período" : "Sem pedidos no período",
      segmentos: FAIXAS_STATUS.map((fx) => ({
        rotulo: fx.rotulo,
        valor: porStatus[fx.chave] || 0,
        cor: fx.cor,
      })),
      iconeCentroHtml: `<strong>${d.pendentes || 0}</strong><span>pendentes</span>`,
    });

    // 3. KPI Card 1 — Tempo médio de espera & conformidade SLA (meta 30 min)
    const meta = d.meta_espera_min || 30;
    const acima = d.acima_do_tempo_esperado || 0;
    const noPrazo = Math.max(0, d.total - acima);
    const pctSla = d.total ? D.percentualInt(noPrazo, d.total) : 0;
    const tomSla = !d.total ? "azul" : (pctSla >= 85 ? "sucesso" : (pctSla >= 65 ? "alerta" : "critica"));
    D.renderKpiCard(cardKpiSla, {
      valor: formatarMinutos(d.tempo_medio_espera_min),
      iconeSvg: ICONE_RELOGIO,
      titulo: "Tempo médio de espera",
      seloDireita: d.total ? `${pctSla}% no prazo` : "Sem dados",
      subtitulo: `Atendimento médio: ${formatarMinutos(d.tempo_medio_atendimento_min)}`,
      progressoPct: d.total ? pctSla : 0,
      rodape: acima
        ? `${D.plural(acima, "pedido acima", "pedidos acima")} da meta de ${meta} min`
        : `Todos os pedidos dentro da meta de ${meta} min`,
      tom: tomSla,
    });

    // 4. Volume Card — Colunas em pílula com destaque de pico + finalizados
    D.renderVolumeCard(cardVolume, {
      titulo: "Volume no período",
      serie: d.serie_periodo,
      resumo: {
        iconeSvg: ICONE_CHECK,
        titulo: "Pedidos finalizados",
        subtitulo: d.taxa_finalizacao != null ? `${d.taxa_finalizacao}% do volume concluído` : "Nenhum finalizado ainda",
        valor: d.finalizados,
      },
    });

    // 5. KPI Card 2 — Satisfação dos pacientes
    const temNota = d.total_avaliacoes > 0 && d.media_avaliacao != null;
    const pctNota = temNota ? Math.round((Number(d.media_avaliacao) / 5) * 100) : 0;
    const tomNota = !temNota ? "azul" : (d.media_avaliacao >= 4.2 ? "sucesso" : (d.media_avaliacao >= 3.2 ? "alerta" : "critica"));
    D.renderKpiCard(cardKpiAvaliacao, {
      valor: temNota ? Number(d.media_avaliacao).toFixed(1) : "—",
      iconeSvg: ICONE_ESTRELA,
      titulo: "Satisfação dos pacientes",
      seloDireita: temNota ? `${Number(d.media_avaliacao).toFixed(1)} / 5 ★` : "Sem notas",
      subtitulo: temNota ? `${D.plural(d.total_avaliacoes, "avaliação registrada", "avaliações registradas")}` : "Nenhuma avaliação recebida neste período",
      progressoPct: pctNota,
      rodape: temNota ? `${pctNota}% de índice de aprovação` : "Aguardando avaliações após finalização",
      tom: tomNota,
    });

    // 6. Painel de Insights com abas
    renderAbaInsights(d);
  }

  function renderAbaInsights(d) {
    const aba = abas.ativa() || "setores";

    if (aba === "setores") {
      legendaInsights.innerHTML = D.legendaHtml(FAIXAS_STATUS);
      const entradas = Object.entries(d.por_andar_status || {})
        .map(([andar, faixas]) => {
          const total = (faixas.pendente || 0) + (faixas.em_andamento || 0) + (faixas.finalizado || 0);
          return { andar, faixas, total };
        })
        .filter((x) => x.total > 0)
        .sort((a, b) => b.total - a.total || (b.faixas.pendente || 0) - (a.faixas.pendente || 0));

      const soma = entradas.reduce((s, x) => s + x.total, 0);
      const itens = entradas.map((x) => {
        const pend = x.faixas.pendente || 0;
        return {
          icone: "🏨",
          tom: pend > 0 ? "alerta" : "azul",
          titulo: D.limparAndar(x.andar),
          subtitulo: `${D.percentualInt(x.total, soma)}% do volume · Andamento ${x.faixas.em_andamento || 0} · Finalizados ${x.faixas.finalizado || 0}`,
          total: x.total,
          badge: pend > 0 ? D.plural(pend, "pendente", "pendentes") : "Em dia",
          badgeTom: pend > 0 ? "alerta" : "sucesso",
          segmentos: FAIXAS_STATUS.map((fx) => ({ rotulo: fx.rotulo, valor: x.faixas[fx.chave] || 0, cor: fx.cor })),
        };
      });
      const nota = d.chamados_sem_andar
        ? `+ ${D.plural(d.chamados_sem_andar, "chamado antigo", "chamados antigos")} sem andar registrado.`
        : "";
      D.renderAtividadeLista(conteudoInsights, itens, { textoVazio: "Nenhum pedido por setor neste período.", notaRodape: nota });
      return;
    }

    if (aba === "servicos") {
      legendaInsights.innerHTML = "";
      const entradas = Object.entries(d.por_servico || {})
        .filter(([, total]) => total > 0)
        .sort((a, b) => b[1] - a[1]);
      const soma = entradas.reduce((s, [, v]) => s + v, 0);
      const itens = entradas.map(([nome, total]) => {
        const meta = META_SERVICO[nome] || { icone: "🛎️", tom: "azul", cor: D.PALETA[2], dica: "Serviço de apoio" };
        return {
          icone: meta.icone,
          tom: meta.tom,
          cor: meta.cor,
          titulo: nome,
          subtitulo: meta.dica,
          total,
          badge: `${D.percentualInt(total, soma)}%`,
          badgeTom: "azul",
        };
      });
      D.renderAtividadeLista(conteudoInsights, itens, { textoVazio: "Nenhum pedido por serviço neste período." });
      return;
    }

    legendaInsights.innerHTML = "";
    D.renderHorariosPico(conteudoInsights, d.por_hora);
  }

  async function carregar() {
    const params = new URLSearchParams();
    Object.entries(filtros).forEach(([chave, valor]) => { if (valor) params.set(chave, valor); });

    try {
      const { dados } = await HRG.fetchJSON(`/hotelaria/api/dashboard/resumo?${params.toString()}`);
      ultimoPayload = dados;
      renderDashboard(dados);
    } catch (e) {
      HRG.toast("Não foi possível atualizar o dashboard.", "erro");
    }
  }

  // ---------------------------------------------------------------------
  // Filtros
  // ---------------------------------------------------------------------
  function renderFiltrosAtivos() {
    D.renderFiltrosAtivos(filtrosAtivosEl, [
      { chave: "q", el: filtroBusca, rotulo: (v) => `Busca: "${v}"` },
      { chave: "servico", el: filtroServico, rotulo: () => `Serviço: ${filtroServico.selectedOptions[0].textContent}` },
      { chave: "status", el: filtroStatus, rotulo: () => `Status: ${filtroStatus.selectedOptions[0].textContent}` },
      { chave: "andar", el: filtroAndar, rotulo: () => `Andar: ${filtroAndar.selectedOptions[0].textContent}` },
      { chave: "data_inicio", el: filtroDataInicio, rotulo: (v) => `De ${v}` },
      { chave: "data_fim", el: filtroDataFim, rotulo: (v) => `Até ${v}` },
    ], (chave) => {
      delete filtros[chave];
      renderFiltrosAtivos();
      carregar();
    });
  }

  function ligarFiltro(el, chave) {
    el.addEventListener("change", () => {
      filtros[chave] = el.value.trim ? el.value.trim() : el.value;
      renderFiltrosAtivos();
      carregar();
    });
  }

  filtroBusca.addEventListener("input", HRG.debounce(() => {
    filtros.q = filtroBusca.value.trim();
    renderFiltrosAtivos();
    carregar();
  }, 350));
  ligarFiltro(filtroServico, "servico");
  ligarFiltro(filtroStatus, "status");
  ligarFiltro(filtroAndar, "andar");
  ligarFiltro(filtroDataInicio, "data_inicio");
  ligarFiltro(filtroDataFim, "data_fim");

  const seletor = D.ligarSeletorPeriodo(document.getElementById("seletorPeriodo"), (valor) => {
    if (valor) filtros.periodo = valor; else delete filtros.periodo;
    carregar();
  });

  document.getElementById("botaoLimparFiltrosDash").addEventListener("click", () => {
    TODOS_OS_CAMPOS.forEach((el) => { el.value = ""; });
    Object.keys(filtros).forEach((chave) => delete filtros[chave]);
    filtros.periodo = "30dias";
    seletor.marcar("30dias");
    renderFiltrosAtivos();
    carregar();
  });

  HRG.ouvirEventos("/hotelaria/api/eventos", carregar, {
    eventos: ["hotelaria"],
  });
})();
