/* ==========================================================================
   HRGDashboard — sistema visual compartilhado pelos Dashboards e Relatórios
   PDF de Enfermagem e Hotelaria.

   Mantém os renderizadores clássicos (usados por templates/relatorio_pdf.html)
   e fornece os componentes Bento modernos dos dashboards interativos:
     - renderHeroCard (card em gradiente com sparkline SVG e quebra 3 colunas)
     - renderDonutCard (card branco com gráfico donut SVG segmentado + legenda)
     - renderKpiCard (card puro com selo numérico, ícone e barra de progresso)
     - renderVolumeCard (colunas em pílula com destaque de pico + resumo inferior)
     - renderAtividadeLista (linhas limpas de ranking por setor/categoria/serviço)
     - renderHorariosPico (perfil de demanda nas 24 horas + insight automático)
     - ligarAbas (navegação por abas no painel de insights)
   ========================================================================== */
window.HRGDashboard = (function () {
  "use strict";

  const escapeHtml = HRG.escapeHtml;

  const estilos = getComputedStyle(document.documentElement);
  function token(nome, reserva) {
    const valor = estilos.getPropertyValue(nome).trim();
    return valor || reserva;
  }
  const PALETA = [
    token("--grafico-1", "#1b3a5c"),
    token("--grafico-2", "#2f5f8f"),
    token("--grafico-3", "#5c8fc4"),
    token("--grafico-4", "#8db5de"),
    token("--grafico-5", "#c2d8ee"),
  ];

  const vazioHtml = `<div class="vazio-dash">Sem dados neste período</div>`;

  function plural(n, singular, pluralTexto) {
    return `${n} ${n === 1 ? singular : pluralTexto}`;
  }

  function limparAndar(andar) {
    return (andar || "").replace(/\s*—\s*LEITOS\s*$/i, "").trim();
  }

  function percentualInt(parte, total) {
    if (!total) return 0;
    return Math.round((parte / total) * 100);
  }

  function tendenciaHtml(comparativo) {
    if (!comparativo) return "";
    const delta = comparativo.delta_percentual;
    let classe = "tendencia-neutra", seta = "→";
    if (delta > 0) { classe = "tendencia-alta"; seta = "▲"; }
    else if (delta < 0) { classe = "tendencia-baixa"; seta = "▼"; }
    return `<span class="tendencia ${classe}" title="Comparado ao período anterior equivalente (${comparativo.total_anterior})">${seta} ${HRG.formatarPercentual(delta)}</span>`;
  }

  // -------------------------------------------------------------------------
  // Renderizadores clássicos (preservados para templates/relatorio_pdf.html)
  // -------------------------------------------------------------------------
  function renderCartoes(container, cartoes) {
    container.innerHTML = cartoes.map((c) => `
      <div class="cartao-dash ${c.destaque ? "destaque" : ""}">
        <div class="rotulo-dash">${c.rotulo}</div>
        <div class="valor-dash">${c.valor}${c.extra || ""}</div>
      </div>
    `).join("");
  }

  function renderBarras(container, itens) {
    if (!itens.length || itens.every((i) => !i.valor)) { container.innerHTML = vazioHtml; return; }
    const max = Math.max(...itens.map((i) => i.valor), 1);
    const total = itens.reduce((s, i) => s + i.valor, 0);
    container.innerHTML = itens.map((i) => `
      <div class="barra-grafico-linha" title="${escapeHtml(i.rotulo)}: ${plural(i.valor, "chamado", "chamados")} (${total ? Math.round((i.valor / total) * 100) : 0}%)">
        <span class="rotulo-barra">${escapeHtml(i.rotulo)}</span>
        <div class="trilha-barra"><div class="preenchimento-barra" style="width:${(i.valor / max) * 100}%${i.cor ? `;background:${i.cor}` : ""}"></div></div>
        <span class="valor-barra">${i.valor}</span>
      </div>
    `).join("");
  }

  function renderPeriodo(container, subtituloEl, serie) {
    const pontos = (serie && serie.pontos) || [];
    if (subtituloEl) subtituloEl.textContent = serie ? serie.descricao : "";
    if (!pontos.length || pontos.every((p) => p.total === 0)) { container.innerHTML = vazioHtml; return; }
    const max = Math.max(...pontos.map((p) => p.total), 1);
    const passoLegenda = pontos.length > 16 ? 3 : 1;
    container.innerHTML = `
      <div class="grafico-periodo ${pontos.length <= 8 ? "poucas-colunas" : ""}">
        ${pontos.map((p, i) => `
          <div class="coluna-periodo" title="${escapeHtml(p.detalhe)}: ${plural(p.total, "chamado", "chamados")}">
            ${p.total && pontos.length <= 31 ? `<span class="valor-coluna">${p.total}</span>` : ""}
            <div class="barra-vertical" style="height:${Math.max((p.total / max) * 100, p.total ? 4 : 1)}%"></div>
            <span class="legenda-periodo">${i % passoLegenda === 0 ? escapeHtml(p.rotulo) : "&nbsp;"}</span>
          </div>
        `).join("")}
      </div>
    `;
  }

  function renderEmpilhado(container, porAndar, faixas, destaque) {
    const entradas = Object.entries(porAndar || {});
    const totais = entradas.map(([, f]) => faixas.reduce((s, fx) => s + (f[fx.chave] || 0), 0));
    if (!entradas.length || totais.every((t) => t === 0)) { container.innerHTML = vazioHtml; return; }
    const max = Math.max(...totais, 1);
    const somaGeral = totais.reduce((s, t) => s + t, 0);
    container.innerHTML = entradas.map(([andar, f], i) => {
      const total = totais[i];
      const segmentos = faixas.map((fx, idx) => (f[fx.chave]
        ? `<i style="width:${(f[fx.chave] / max) * 100}%;background:${fx.cor || PALETA[idx % PALETA.length]}" title="${escapeHtml(fx.rotulo)}: ${f[fx.chave]}"></i>`
        : "")).join("");
      const detalhe = faixas.map((fx) => `${fx.rotulo} ${f[fx.chave] || 0}`).join(", ");
      const fxDestaque = faixas.find((fx) => fx.chave === destaque);
      const rotuloAndar = limparAndar(andar);
      return `
        <div class="barra-grafico-linha" title="${escapeHtml(rotuloAndar)}: ${total} chamados (${escapeHtml(detalhe)})">
          <span class="rotulo-barra">${escapeHtml(rotuloAndar)}</span>
          <div class="trilha-barra empilhada">${segmentos}</div>
          <span class="valor-barra">${total}</span>
        </div>
        <div class="andar-total">${somaGeral ? Math.round((total / somaGeral) * 100) : 0}% do total${fxDestaque ? ` · ${escapeHtml(plural(f[destaque] || 0, ...(fxDestaque.rodape || [fxDestaque.rotulo.toLowerCase(), fxDestaque.rotulo.toLowerCase()])))}` : ""}</div>
      `;
    }).join("");
  }

  function legendaHtml(faixas) {
    return faixas.map((fx, idx) => `<span><i style="background:${fx.cor || PALETA[idx % PALETA.length]}"></i>${escapeHtml(fx.rotulo)}</span>`).join("");
  }

  // -------------------------------------------------------------------------
  // Utilitários SVG (curvas suaves Bézier e gráficos modernos)
  // -------------------------------------------------------------------------
  function caminhoSuaveSvg(coords) {
    if (!coords.length) return "";
    if (coords.length === 1) return `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
    let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[i];
      const p1 = coords[i + 1];
      const cx = ((p0.x + p1.x) / 2).toFixed(1);
      d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }

  function sparklineHeroSvg(pontos) {
    const largura = 280;
    const altura = 58;
    const padY = 8;
    const valores = (pontos || []).map((p) => Number(p.total) || 0);
    const serie = valores.length >= 2 ? valores : [0, 0, 0, 0];
    const max = Math.max(...serie, 1);

    const coords = serie.map((v, i) => ({
      x: (i / (serie.length - 1)) * largura,
      y: altura - padY - (v / max) * (altura - padY * 2),
    }));
    const coordsMedia = serie.map((v, i) => {
      const ant = serie[Math.max(0, i - 1)];
      const prox = serie[Math.min(serie.length - 1, i + 1)];
      const media = (ant + v + prox) / 3;
      return {
        x: (i / (serie.length - 1)) * largura,
        y: altura - padY - (media / max) * (altura - padY * 2) + 4,
      };
    });

    const linhaPrincipal = caminhoSuaveSvg(coords);
    const linhaSecundaria = caminhoSuaveSvg(coordsMedia);
    const area = `${linhaPrincipal} L ${largura} ${altura} L 0 ${altura} Z`;

    return `
      <svg class="dash-hero-wave" viewBox="0 0 ${largura} ${altura}" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="hrgHeroArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.0"/>
          </linearGradient>
        </defs>
        <path d="${area}" fill="url(#hrgHeroArea)"/>
        <path d="${linhaSecundaria}" fill="none" stroke="rgba(255,255,255,0.34)" stroke-width="1.6" stroke-linecap="round"/>
        <path d="${linhaPrincipal}" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"/>
      </svg>
    `;
  }

  // -------------------------------------------------------------------------
  // Componentes Bento Modernos
  // -------------------------------------------------------------------------

  // Card Hero (gradiente + grande KPI + curva de tendência + quebra 3 colunas)
  function renderHeroCard(container, cfg) {
    if (!container) return;
    const comp = cfg.comparativo;
    let seloTrend = "";
    if (comp) {
      const d = comp.delta_percentual;
      const seta = d > 0 ? "▲" : (d < 0 ? "▼" : "→");
      seloTrend = `<span class="dash-hero-trend" title="Comparado ao período anterior (${comp.total_anterior})">${seta} ${escapeHtml(HRG.formatarPercentual(d))}</span>`;
    }
    const colunas = (cfg.rodape || []).map((item) => `
      <div class="dash-hero-col">
        <span class="dash-hero-col-rotulo">${escapeHtml(item.rotulo)}</span>
        <strong class="dash-hero-col-pct">${item.percentual}%</strong>
        <small class="dash-hero-col-qtd">${item.total}</small>
      </div>
    `).join("");

    container.innerHTML = `
      <div class="dash-hero-card ${cfg.tema ? `tema-${escapeHtml(cfg.tema)}` : ""}">
        <div class="dash-hero-topo">
          <span class="dash-hero-titulo">${escapeHtml(cfg.titulo)}</span>
          ${seloTrend}
        </div>
        <div class="dash-hero-valor">${escapeHtml(String(cfg.valor))}</div>
        <div class="dash-hero-sub">${escapeHtml(cfg.subtitulo || "")}</div>
        ${sparklineHeroSvg(cfg.pontos)}
        <div class="dash-hero-rodape">${colunas}</div>
      </div>
    `;
  }

  // Card Donut Segmentado (grande métrica + legenda lateral + anel SVG)
  function renderDonutCard(container, cfg) {
    if (!container) return;
    const segmentos = cfg.segmentos || [];
    const soma = segmentos.reduce((s, x) => s + (x.valor || 0), 0);
    const raio = 48;
    const circ = 2 * Math.PI * raio;
    const ativos = segmentos.filter((s) => (s.valor || 0) > 0);
    const gap = ativos.length > 1 ? 6 : 0;

    let offset = 0;
    const arcos = soma > 0
      ? ativos.map((seg) => {
          const fracao = seg.valor / soma;
          const comp = Math.max(fracao * circ - gap, 4);
          const dashArray = `${comp.toFixed(2)} ${(circ - comp).toFixed(2)}`;
          const dashOffset = (-offset).toFixed(2);
          offset += fracao * circ;
          return `<circle cx="64" cy="64" r="${raio}" fill="none" stroke="${seg.cor}" stroke-width="13" stroke-linecap="round" stroke-dasharray="${dashArray}" stroke-dashoffset="${dashOffset}"><title>${escapeHtml(seg.rotulo)}: ${seg.valor} (${percentualInt(seg.valor, soma)}%)</title></circle>`;
        }).join("")
      : "";

    const legenda = segmentos.map((seg) => {
      const pct = percentualInt(seg.valor || 0, soma);
      return `
        <div class="dash-donut-leg-item">
          <div class="dash-donut-leg-topo">
            <span class="dash-donut-ponto" style="background:${seg.cor}"></span>
            <span class="dash-donut-leg-rotulo">${escapeHtml(seg.rotulo)}</span>
          </div>
          <div class="dash-donut-leg-vals">
            <strong>${pct}%</strong>
            <span>${seg.valor || 0}</span>
          </div>
        </div>
      `;
    }).join("");

    container.innerHTML = `
      <div class="dash-bento-card dash-donut-card">
        <div class="dash-card-cabecalho">
          <div>
            <span class="dash-card-rotulo">${escapeHtml(cfg.titulo)}</span>
            <div class="dash-donut-headline">${escapeHtml(String(cfg.valorDestaque))}</div>
            ${cfg.subtitulo ? `<span class="dash-card-sub">${escapeHtml(cfg.subtitulo)}</span>` : ""}
          </div>
        </div>
        <div class="dash-donut-corpo">
          <div class="dash-donut-legenda">${legenda}</div>
          <div class="dash-donut-wrap">
            <svg class="dash-donut-svg" viewBox="0 0 128 128" role="img" aria-label="${escapeHtml(cfg.titulo)}">
              <circle cx="64" cy="64" r="${raio}" fill="none" stroke="#eef2f7" stroke-width="13"/>
              <g transform="rotate(-90 64 64)">${arcos}</g>
            </svg>
            <div class="dash-donut-centro">
              ${cfg.iconeCentroHtml || `<strong>${soma}</strong><span>total</span>`}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // Card Puro de KPI (badge numérico à esquerda + título/barra de progresso à direita)
  function renderKpiCard(container, cfg) {
    if (!container) return;
    const pct = Math.max(0, Math.min(100, Number(cfg.progressoPct) || 0));
    const tom = escapeHtml(cfg.tom || "azul");
    container.innerHTML = `
      <div class="dash-bento-card dash-kpi-card">
        <div class="dash-kpi-badge tom-${tom}">
          <strong>${escapeHtml(String(cfg.valor))}</strong>
          <span class="dash-kpi-icone" aria-hidden="true">${cfg.iconeSvg || ""}</span>
        </div>
        <div class="dash-kpi-conteudo">
          <div class="dash-kpi-topo">
            <span class="dash-kpi-titulo">${escapeHtml(cfg.titulo)}</span>
            ${cfg.seloDireita ? `<span class="dash-kpi-selo tom-${tom}">${escapeHtml(cfg.seloDireita)}</span>` : ""}
          </div>
          ${cfg.subtitulo ? `<div class="dash-kpi-sub">${escapeHtml(cfg.subtitulo)}</div>` : ""}
          <div class="dash-kpi-barra-trilha" aria-hidden="true">
            <div class="dash-kpi-barra-fill tom-${tom}" style="width:${pct}%"></div>
          </div>
          ${cfg.rodape ? `<div class="dash-kpi-rodape">${escapeHtml(cfg.rodape)}</div>` : ""}
        </div>
      </div>
    `;
  }

  // Card de Volume em Pílula Vertical (estilo "Post Stats" com pico ★ + resumo inferior)
  function renderVolumeCard(container, cfg) {
    if (!container) return;
    const serie = cfg.serie || {};
    const pontos = serie.pontos || [];
    const temDados = pontos.length > 0 && pontos.some((p) => p.total > 0);
    const max = Math.max(...pontos.map((p) => p.total || 0), 1);
    const idxPico = temDados ? pontos.reduce((best, p, i, arr) => ((p.total || 0) > (arr[best].total || 0) ? i : best), 0) : -1;
    const passo = pontos.length > 16 ? 3 : (pontos.length > 10 ? 2 : 1);

    let corpoGrafico;
    if (!temDados) {
      corpoGrafico = `<div class="vazio-dash" style="padding:36px 12px;">Sem chamados no período selecionado</div>`;
    } else {
      const colunasHtml = pontos.map((p, i) => {
        const val = p.total || 0;
        const pct = Math.max(Math.round((val / max) * 100), val > 0 ? 10 : 4);
        const ehPico = i === idxPico && val > 0;
        const mostrarLeg = i % passo === 0 || ehPico;
        return `
          <div class="dash-pill-col${ehPico ? " pico" : ""}" title="${escapeHtml(p.detalhe)}: ${plural(val, "chamado", "chamados")}">
            <div class="dash-pill-trilha">
              <div class="dash-pill-fill" style="height:${pct}%">
                ${ehPico ? `<span class="dash-pill-estrela" aria-hidden="true">★</span>` : ""}
              </div>
            </div>
            <span class="dash-pill-leg">${mostrarLeg ? escapeHtml(p.rotulo) : "&nbsp;"}</span>
          </div>
        `;
      }).join("");
      corpoGrafico = `<div class="dash-pill-grafico${pontos.length <= 8 ? " compacto" : ""}">${colunasHtml}</div>`;
    }

    const resumo = cfg.resumo || {};
    container.innerHTML = `
      <div class="dash-bento-card dash-volume-card">
        <div class="dash-card-cabecalho">
          <div>
            <span class="dash-card-rotulo">${escapeHtml(cfg.titulo || "Volume no período")}</span>
            <span class="dash-card-sub">${escapeHtml(serie.descricao || "")}</span>
          </div>
          ${temDados && idxPico >= 0 ? `<span class="dash-pico-chip" title="Maior volume no período">★ Pico: ${pontos[idxPico].total}</span>` : ""}
        </div>
        ${corpoGrafico}
        <div class="dash-volume-rodape">
          <div class="dash-volume-rodape-esq">
            <span class="dash-volume-icone" aria-hidden="true">${resumo.iconeSvg || ""}</span>
            <div>
              <strong>${escapeHtml(resumo.titulo || "Finalizados")}</strong>
              <span>${escapeHtml(resumo.subtitulo || "")}</span>
            </div>
          </div>
          <span class="dash-volume-numero">${escapeHtml(String(resumo.valor ?? 0))}</span>
        </div>
      </div>
    `;
  }

  // Lista moderna de ranking/atividade (estilo "Post Activity")
  function renderAtividadeLista(container, itens, opcoes) {
    if (!container) return;
    const cfg = opcoes || {};
    if (!itens || !itens.length) {
      container.innerHTML = `<div class="vazio-dash">${escapeHtml(cfg.textoVazio || "Sem registros para os filtros aplicados.")}</div>`;
      return;
    }
    const max = Math.max(...itens.map((x) => x.total || 0), 1);

    container.innerHTML = `
      <div class="dash-lista-atividade">
        ${itens.map((item) => {
          const segmentos = item.segmentos && item.segmentos.length
            ? `<div class="dash-lista-barra-empilhada">${item.segmentos.map((s) => (
                s.valor ? `<i style="width:${(s.valor / max) * 100}%;background:${s.cor}" title="${escapeHtml(s.rotulo)}: ${s.valor}"></i>` : ""
              )).join("")}</div>`
            : `<div class="dash-lista-barra-simples"><i style="width:${((item.total || 0) / max) * 100}%;background:${item.cor || PALETA[2]}"></i></div>`;

          return `
            <div class="dash-lista-linha">
              <span class="dash-lista-icone tom-${escapeHtml(item.tom || "azul")}" aria-hidden="true">${item.icone || "•"}</span>
              <div class="dash-lista-info">
                <div class="dash-lista-titulo-row">
                  <strong>${escapeHtml(item.titulo)}</strong>
                  ${item.tag ? `<span class="dash-lista-tag">${escapeHtml(item.tag)}</span>` : ""}
                </div>
                <span class="dash-lista-sub">${escapeHtml(item.subtitulo || "")}</span>
                ${segmentos}
              </div>
              <div class="dash-lista-metricas">
                <strong class="dash-lista-total">${item.total}</strong>
                ${item.badge ? `<span class="dash-lista-badge tom-${escapeHtml(item.badgeTom || "neutro")}">${escapeHtml(item.badge)}</span>` : ""}
              </div>
            </div>
          `;
        }).join("")}
      </div>
      ${cfg.notaRodape ? `<p class="dash-lista-nota">${escapeHtml(cfg.notaRodape)}</p>` : ""}
    `;
  }

  // Perfil de 24 horas (Horários de pico — usando `por_hora` da API)
  function renderHorariosPico(container, porHora) {
    if (!container) return;
    const horas = Array.isArray(porHora) && porHora.length === 24 ? porHora : new Array(24).fill(0);
    const total = horas.reduce((s, n) => s + (n || 0), 0);
    if (!total) {
      container.innerHTML = `<div class="vazio-dash">Sem dados de horário neste período.</div>`;
      return;
    }

    const max = Math.max(...horas, 1);
    const horaPico = horas.indexOf(max);
    const turnos = [
      { nome: "Madrugada (00h–05h)", soma: horas.slice(0, 6).reduce((a, b) => a + b, 0) },
      { nome: "Manhã (06h–11h)", soma: horas.slice(6, 12).reduce((a, b) => a + b, 0) },
      { nome: "Tarde (12h–17h)", soma: horas.slice(12, 18).reduce((a, b) => a + b, 0) },
      { nome: "Noite (18h–23h)", soma: horas.slice(18, 24).reduce((a, b) => a + b, 0) },
    ];
    const turnoTop = turnos.slice().sort((a, b) => b.soma - a.soma)[0];

    const barras = horas.map((v, h) => {
      const pct = Math.max(Math.round((v / max) * 100), v > 0 ? 10 : 3);
      const ehPico = v === max && v > 0;
      const rotulo = `${String(h).padStart(2, "0")}h`;
      return `
        <div class="dash-hora-col${ehPico ? " pico" : ""}" title="${rotulo}–${String((h + 1) % 24).padStart(2, "0")}h: ${plural(v, "chamado", "chamados")}">
          <div class="dash-hora-trilha">
            <div class="dash-hora-fill" style="height:${pct}%"></div>
          </div>
          <span class="dash-hora-leg">${h % 3 === 0 ? rotulo : ""}</span>
        </div>
      `;
    }).join("");

    container.innerHTML = `
      <div class="dash-pico-insight">
        <span><strong>Maior demanda às ${String(horaPico).padStart(2, "0")}h</strong> (${plural(max, "chamado", "chamados")})</span>
        <span>Turno mais ativo: <strong>${escapeHtml(turnoTop.nome)}</strong> (${percentualInt(turnoTop.soma, total)}%)</span>
      </div>
      <div class="dash-horas-grafico">${barras}</div>
      <div class="dash-turnos-resumo">
        ${turnos.map((t) => `
          <div class="dash-turno-item">
            <span>${escapeHtml(t.nome.split(" ")[0])}</span>
            <strong>${percentualInt(t.soma, total)}%</strong>
            <small>${t.soma}</small>
          </div>
        `).join("")}
      </div>
    `;
  }

  // Navegação por abas (estilo "Post Activity | User")
  function ligarAbas(container, aoMudar) {
    if (!container) return { ativa: () => "" };
    let atual = "";
    const botoes = container.querySelectorAll("[data-aba]");
    botoes.forEach((b) => {
      if (b.classList.contains("ativa")) atual = b.dataset.aba;
      b.addEventListener("click", () => {
        const alvo = b.dataset.aba;
        if (alvo === atual) return;
        atual = alvo;
        botoes.forEach((x) => {
          const sel = x.dataset.aba === atual;
          x.classList.toggle("ativa", sel);
          x.setAttribute("aria-selected", String(sel));
        });
        if (aoMudar) aoMudar(atual);
      });
    });
    return { ativa: () => atual };
  }

  // Seletor Hoje | 7 dias | 30 dias | Tudo. Devolve `marcar(valor)`.
  function ligarSeletorPeriodo(elemento, aoMudar) {
    function marcar(valor) {
      elemento.querySelectorAll("button").forEach((b) => b.classList.toggle("ativo", b.dataset.periodo === (valor || "")));
    }
    elemento.querySelectorAll("button").forEach((botao) => {
      botao.addEventListener("click", () => {
        marcar(botao.dataset.periodo);
        aoMudar(botao.dataset.periodo || "");
      });
    });
    return { marcar };
  }

  function ligarPainelFiltros(botao, painel) {
    if (!botao || !painel) return;
    botao.addEventListener("click", () => {
      const abrir = painel.hidden;
      painel.hidden = !abrir;
      botao.setAttribute("aria-expanded", String(abrir));
    });
  }

  function renderFiltrosAtivos(container, definicoes, aoRemover) {
    const ativos = definicoes.filter((d) => d.el.value && d.el.value !== d.ignorar);
    if (!ativos.length) { container.innerHTML = ""; return; }
    container.innerHTML = ativos.map((d) => `
      <span class="filtro-ativo-chip" data-chave="${d.chave}">${escapeHtml(d.rotulo(d.el.value))}<button type="button" aria-label="Remover filtro">✕</button></span>
    `).join("");
    container.querySelectorAll(".filtro-ativo-chip button").forEach((botao) => {
      botao.addEventListener("click", () => {
        const def = definicoes.find((d) => d.chave === botao.parentElement.dataset.chave);
        if (def) { def.el.value = def.ignorar || ""; aoRemover(def.chave); }
      });
    });
  }

  return {
    PALETA,
    plural,
    limparAndar,
    percentualInt,
    tendenciaHtml,
    renderCartoes,
    renderBarras,
    renderPeriodo,
    renderEmpilhado,
    legendaHtml,
    renderHeroCard,
    renderDonutCard,
    renderKpiCard,
    renderVolumeCard,
    renderAtividadeLista,
    renderHorariosPico,
    ligarAbas,
    ligarSeletorPeriodo,
    ligarPainelFiltros,
    renderFiltrosAtivos,
  };
})();
