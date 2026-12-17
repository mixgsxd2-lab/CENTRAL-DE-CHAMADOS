(function () {
  "use strict";

  const D = HRGDashboard;
  const escapeHtml = HRG.escapeHtml;
  const formatarMinutos = HRG.formatarMinutos;

  const CORES_PRIORIDADE = {
    critica: "#d9483b",
    media: "#5c8fc4",
    baixa: "#2e9e6d",
  };

  const FAIXAS_PRIORIDADE = [
    { chave: "critica", rotulo: "Crítico", cor: CORES_PRIORIDADE.critica },
    { chave: "media", rotulo: "Médio", cor: CORES_PRIORIDADE.media },
    { chave: "baixa", rotulo: "Baixo", cor: CORES_PRIORIDADE.baixa },
  ];

  const META_CATEGORIA = {
    "Urgência": { icone: "🚨", tom: "critica", cor: "#d9483b", dica: "Atendimento imediato" },
    "Dor": { icone: "😣", tom: "critica", cor: "#e06d53", dica: "Avaliação e manejo da dor" },
    "Soro": { icone: "💧", tom: "azul", cor: "#5c8fc4", dica: "Infusão e acesso venoso" },
    "Falar com Enfermagem": { icone: "💬", tom: "sucesso", cor: "#2e9e6d", dica: "Dúvidas e orientações" },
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
  const filtroStatus = document.getElementById("filtroStatus");
  const filtroPrioridade = document.getElementById("filtroPrioridade");
  const filtroAndar = document.getElementById("filtroAndar");
  const filtroCategoria = document.getElementById("filtroCategoria");
  const filtroDataInicio = document.getElementById("filtroDataInicio");
  const filtroDataFim = document.getElementById("filtroDataFim");
  const filtrosAtivosEl = document.getElementById("filtrosAtivos");

  D.ligarPainelFiltros(document.getElementById("botaoFiltrosAvancados"), document.getElementById("painelFiltrosAvancados"));
  const abas = D.ligarAbas(document.getElementById("abasInsights"), () => {
    if (ultimoPayload) renderAbaInsights(ultimoPayload);
  });

  const TODOS_OS_CAMPOS = [filtroBusca, filtroStatus, filtroPrioridade, filtroAndar, filtroCategoria, filtroDataInicio, filtroDataFim];

  function textoPeriodoAtivo() {
    const mapa = { hoje: "Hoje", "7dias": "Últimos 7 dias", "30dias": "Últimos 30 dias" };
    return mapa[filtros.periodo] || "Todo o histórico";
  }

  function renderPulso(d) {
    if (!pulsoEl) return;
    if (d.criticos_ativos > 0) {
      const espera = d.mais_antigo_pendente
        ? ` · maior espera: Leito ${escapeHtml(d.mais_antigo_pendente.leito)} (${formatarMinutos(d.mais_antigo_pendente.tempo_espera_min)})`
        : "";
      pulsoEl.innerHTML = `<span class="dash-pulso-chip critico"><i class="dash-pulso-ponto"></i>${D.plural(d.criticos_ativos, "crítico ativo", "críticos ativos")}${espera}</span>`;
    } else if (d.pendentes > 0 && d.mais_antigo_pendente) {
      pulsoEl.innerHTML = `<span class="dash-pulso-chip atencao"><i class="dash-pulso-ponto"></i>${D.plural(d.pendentes, "pendente", "pendentes")} · maior espera: Leito ${escapeHtml(d.mais_antigo_pendente.leito)} (${formatarMinutos(d.mais_antigo_pendente.tempo_espera_min)})</span>`;
    } else {
      pulsoEl.innerHTML = `<span class="dash-pulso-chip ok"><i class="dash-pulso-ponto"></i>Operação estável · sem críticos ativos</span>`;
    }
  }

  function renderDashboard(d) {
    renderPulso(d);

    // 1. Hero Card (Total + curva de tendência + status)
    D.renderHeroCard(cardHero, {
      titulo: "Total de chamados",
      valor: d.total,
      subtitulo: textoPeriodoAtivo(),
      comparativo: d.comparativo_periodo_anterior,
      pontos: (d.serie_periodo && d.serie_periodo.pontos) || [],
      tema: "enfermagem",
      rodape: [
        { rotulo: "Pendentes", percentual: D.percentualInt(d.pendentes, d.total), total: d.pendentes },
        { rotulo: "Em atend.", percentual: D.percentualInt(d.em_atendimento, d.total), total: d.em_atendimento },
        { rotulo: "Finalizados", percentual: D.percentualInt(d.finalizados, d.total), total: d.finalizados },
      ],
    });

    // 2. Donut Card (Distribuição por prioridade + taxa de resolução)
    const porPrio = d.por_prioridade || {};
    const taxaTexto = d.taxa_finalizacao != null ? `${Math.round(d.taxa_finalizacao)}%` : "—";
    D.renderDonutCard(cardDonut, {
      titulo: "Prioridade clínica",
      valorDestaque: taxaTexto,
      subtitulo: d.taxa_finalizacao != null ? "Taxa de resolução no período" : "Sem chamados no período",
      segmentos: FAIXAS_PRIORIDADE.map((fx) => ({
        rotulo: fx.rotulo,
        valor: porPrio[fx.chave] || 0,
        cor: fx.cor,
      })),
      iconeCentroHtml: `<strong>${porPrio.critica || 0}</strong><span>críticos</span>`,
    });

    // 3. KPI Card 1 — Tempo médio de espera & conformidade SLA
    const noPrazo = Math.max(0, d.total - (d.acima_do_tempo_esperado || 0));
    const pctSla = d.total ? D.percentualInt(noPrazo, d.total) : 0;
    const tomSla = !d.total ? "azul" : (pctSla >= 85 ? "sucesso" : (pctSla >= 65 ? "alerta" : "critica"));
    D.renderKpiCard(cardKpiSla, {
      valor: formatarMinutos(d.tempo_medio_espera_min),
      iconeSvg: ICONE_RELOGIO,
      titulo: "Tempo médio de espera",
      seloDireita: d.total ? `${pctSla}% no prazo` : "Sem dados",
      subtitulo: `Atendimento médio: ${formatarMinutos(d.tempo_medio_atendimento_min)}`,
      progressoPct: d.total ? pctSla : 0,
      rodape: d.acima_do_tempo_esperado
        ? `${D.plural(d.acima_do_tempo_esperado, "chamado acima", "chamados acima")} da meta de SLA (10/20/40 min)`
        : "Todos os atendimentos dentro da meta de SLA",
      tom: tomSla,
    });

    // 4. Volume Card — Colunas em pílula com destaque de pico + finalizados
    D.renderVolumeCard(cardVolume, {
      titulo: "Volume no período",
      serie: d.serie_periodo,
      resumo: {
        iconeSvg: ICONE_CHECK,
        titulo: "Atendimentos finalizados",
        subtitulo: d.taxa_finalizacao != null ? `${d.taxa_finalizacao}% do volume concluído` : "Nenhum finalizado ainda",
        valor: d.finalizados,
      },
    });

    // 5. KPI Card 2 — Satisfação dos pacientes
    const temNota = d.total_avaliacoes > 0 && d.avaliacao_media != null;
    const pctNota = temNota ? Math.round((Number(d.avaliacao_media) / 5) * 100) : 0;
    const tomNota = !temNota ? "azul" : (d.avaliacao_media >= 4.2 ? "sucesso" : (d.avaliacao_media >= 3.2 ? "alerta" : "critica"));
    D.renderKpiCard(cardKpiAvaliacao, {
      valor: temNota ? Number(d.avaliacao_media).toFixed(1) : "—",
      iconeSvg: ICONE_ESTRELA,
      titulo: "Satisfação dos pacientes",
      seloDireita: temNota ? `${Number(d.avaliacao_media).toFixed(1)} / 5 ★` : "Sem notas",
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
      legendaInsights.innerHTML = D.legendaHtml(FAIXAS_PRIORIDADE);
      const entradas = Object.entries(d.por_andar_prioridade || {})
        .map(([andar, faixas]) => {
          const total = (faixas.critica || 0) + (faixas.media || 0) + (faixas.baixa || 0);
          return { andar, faixas, total };
        })
        .filter((x) => x.total > 0)
        .sort((a, b) => b.total - a.total || (b.faixas.critica || 0) - (a.faixas.critica || 0));

      const soma = entradas.reduce((s, x) => s + x.total, 0);
      const itens = entradas.map((x) => {
        const crit = x.faixas.critica || 0;
        return {
          icone: "🏥",
          tom: crit > 0 ? "critica" : "azul",
          titulo: D.limparAndar(x.andar),
          subtitulo: `${D.percentualInt(x.total, soma)}% do volume · Médio ${x.faixas.media || 0} · Baixo ${x.faixas.baixa || 0}`,
          total: x.total,
          badge: crit > 0 ? D.plural(crit, "crítico", "críticos") : "Sem críticos",
          badgeTom: crit > 0 ? "critica" : "sucesso",
          segmentos: FAIXAS_PRIORIDADE.map((fx) => ({ rotulo: fx.rotulo, valor: x.faixas[fx.chave] || 0, cor: fx.cor })),
        };
      });
      D.renderAtividadeLista(conteudoInsights, itens, { textoVazio: "Nenhum chamado por setor neste período." });
      return;
    }

    if (aba === "categorias") {
      legendaInsights.innerHTML = "";
      const porCat = d.por_categoria || {};
      const entradas = Object.entries(porCat)
        .filter(([, total]) => total > 0)
        .sort((a, b) => b[1] - a[1]);
      const soma = entradas.reduce((s, [, v]) => s + v, 0);
      const itens = entradas.map(([nome, total]) => {
        const meta = META_CATEGORIA[nome] || { icone: "📋", tom: "azul", cor: D.PALETA[2], dica: "Solicitação clínica" };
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
      D.renderAtividadeLista(conteudoInsights, itens, { textoVazio: "Nenhum chamado por categoria neste período." });
      return;
    }

    legendaInsights.innerHTML = "";
    D.renderHorariosPico(conteudoInsights, d.por_hora);
  }

  async function carregar() {
    const params = new URLSearchParams();
    Object.entries(filtros).forEach(([chave, valor]) => { if (valor) params.set(chave, valor); });

    try {
      const { dados } = await HRG.fetchJSON(`/api/enfermagem/metricas?${params.toString()}`);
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
      { chave: "status", el: filtroStatus, rotulo: () => `Status: ${filtroStatus.selectedOptions[0].textContent}` },
      { chave: "prioridade", el: filtroPrioridade, rotulo: () => `Prioridade: ${filtroPrioridade.selectedOptions[0].textContent}` },
      { chave: "andar", el: filtroAndar, rotulo: () => `Andar: ${filtroAndar.selectedOptions[0].textContent}` },
      { chave: "categoria", el: filtroCategoria, rotulo: (v) => `Tipo: ${v}` },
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
  ligarFiltro(filtroStatus, "status");
  ligarFiltro(filtroPrioridade, "prioridade");
  ligarFiltro(filtroAndar, "andar");
  ligarFiltro(filtroCategoria, "categoria");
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

  HRG.ouvirEventos("/api/enfermagem/eventos", carregar, {
    eventos: ["enfermagem"],
  });
})();
