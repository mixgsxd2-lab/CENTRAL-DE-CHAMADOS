(function () {
  "use strict";

  const escapeHtml = HRG.escapeHtml;
  const formatarMinutos = HRG.formatarMinutos;

  // A partir de quanto da meta do SLA já consumida o selo de tempo de
  // espera passa de "ok" para "alerta" (antes de efetivamente estourar e
  // virar "atrasado", que é quem manda no `acima_do_tempo_esperado` vindo
  // do backend — ver enfermagem/priority.py::excedeu_sla).
  const LIMIAR_ALERTA_SLA = 0.7;

  function nivelTempoEspera(c) {
    if (c.acima_do_tempo_esperado) return "atrasado";
    if (c.sla_min && c.tempo_espera_min >= c.sla_min * LIMIAR_ALERTA_SLA) return "alerta";
    return "ok";
  }

  function seloTempoEspera(c) {
    const meta = c.sla_min != null ? ` <span class="meta-tempo">/ meta ${Math.round(c.sla_min)}min</span>` : "";
    return `<span class="selo-tempo selo-tempo-${nivelTempoEspera(c)}">⏱ ${formatarMinutos(c.tempo_espera_min)}${meta}</span>`;
  }

  const lista = document.getElementById("listaChamados");
  const fundoModal = document.getElementById("fundoModal");
  const modalChamado = document.getElementById("modalChamado");
  const filtrosAtivosEl = document.getElementById("filtrosAtivos");

  const chipsStatus = document.getElementById("chipsStatus");
  const chipsPrioridade = document.getElementById("chipsPrioridade");
  const botaoFiltrosAvancados = document.getElementById("botaoFiltrosAvancados");
  const painelFiltrosAvancados = document.getElementById("painelFiltrosAvancados");
  const filtroBusca = document.getElementById("filtroBusca");
  const filtroAndar = document.getElementById("filtroAndar");
  const filtroLeito = document.getElementById("filtroLeito");
  const filtroCategoria = document.getElementById("filtroCategoria");
  const filtroPeriodo = document.getElementById("filtroPeriodo");
  const filtroOrdenar = document.getElementById("filtroOrdenar");
  const botaoLimparFiltros = document.getElementById("botaoLimparFiltros");

  // A Central mostra apenas chamados que ainda precisam de ação — finalizados
  // vivem só no Histórico. O filtro de status "" (Todos ativos) e as opções
  // "Pendentes" / "Em atendimento" são as únicas expostas na UI, e no
  // servidor pedimos a lista já sem finalizados (`status_ativos=1`).
  const filtros = { status: "", prioridade: "", status_ativos: "1" };
  let chamadoAbertoId = null;
  let chamadoPendenteAbrir = parseInt(new URLSearchParams(window.location.search).get("chamado") || "", 10) || null;
  let atribuicaoAberta = false;
  let rascunhoProfissional = "";
  let ultimaListaConhecida = [];
  const idsRecemChegados = new Set();
  const usuarioLogadoNome = (modalChamado && modalChamado.dataset.usuarioNome || "").replace(/\s+/g, " ").trim();
  const usuarioLogadoOrigem = (modalChamado && modalChamado.dataset.usuarioOrigem || "").trim();
  const RE_NOME_PROFISSIONAL = /^\p{L}[\p{L}\s'’.-]{1,119}$/u;
  const podeSugerirProprioNome = Boolean(
    usuarioLogadoOrigem === "api_central" &&
    usuarioLogadoNome.length >= 2 &&
    usuarioLogadoNome.length <= 120 &&
    RE_NOME_PROFISSIONAL.test(usuarioLogadoNome)
  );
  const detectorLista = HRG.criarDetectorDeMudanca();
  // Detecta chegada de chamados novos a partir da fila completa (sem
  // filtro) do /tv — assim, trocar os filtros da lista abaixo nunca soa o
  // alerta por engano para um chamado que só "reapareceu" na tela.
  const detectorNovosChamados = HRG.criarDetectorDeNovosChamados();

  // ---------------------------------------------------------------------
  // Carregamento
  // ---------------------------------------------------------------------
  async function carregarStats() {
    try {
      const { dados } = await HRG.fetchJSON("/api/enfermagem/tv");
      document.getElementById("statPendentes").textContent = dados.contadores.pendentes;
      document.getElementById("statEmAtendimento").textContent = dados.contadores.em_atendimento;
      document.getElementById("statCriticos").textContent = dados.contadores.criticos;
      document.getElementById("statAtrasados").textContent = dados.contadores.atrasados;
      document.getElementById("statFinalizadosHoje").textContent = dados.contadores.finalizados_hoje;
      HRG.atualizarBadgeApp(dados.contadores.pendentes);

      const novos = detectorNovosChamados(dados.fila || []);
      if (novos.length) {
        const ordem = { critica: 0, media: 1, baixa: 2 };
        const destaque = novos.slice().sort((a, b) => (ordem[a.prioridade] ?? 2) - (ordem[b.prioridade] ?? 2))[0];
        novos.forEach((n) => {
          idsRecemChegados.add(n.id);
          setTimeout(() => idsRecemChegados.delete(n.id), 6500);
        });
        const msg = novos.length === 1
          ? `${destaque.prioridade_emoji || "🔔"} Novo chamado ${destaque.prioridade_label} · Leito ${destaque.leito} (${destaque.categoria})`
          : `${destaque.prioridade_emoji || "🔔"} ${novos.length} novos chamados recebidos (mais urgente: Leito ${destaque.leito})`;
        HRG.notificarNovoChamado({
          prioridade: destaque.prioridade,
          mensagem: msg,
          aoClicar: () => abrirModalPorId(destaque.id),
        });
      }
    } catch (e) {
      // Silencioso: o polling tenta de novo no próximo ciclo. Um erro aqui
      // não deve interromper a lista principal, que tem seu próprio tratamento.
    }
  }

  function paramsAtuais() {
    const params = new URLSearchParams();
    Object.entries(filtros).forEach(([chave, valor]) => { if (valor) params.set(chave, valor); });
    return params;
  }

  async function carregarLista() {
    const params = paramsAtuais();
    let chamados;
    try {
      const { dados } = await HRG.fetchJSON(`/api/enfermagem/chamados?${params.toString()}`);
      chamados = dados;
    } catch (e) {
      if (!ultimaListaConhecida.length) {
        lista.innerHTML = `<div class="estado-vazio">Não foi possível carregar os chamados. Verifique sua conexão.</div>`;
      }
      return;
    }

    ultimaListaConhecida = chamados;
    if (chamadoPendenteAbrir) {
      const alvo = chamados.find((c) => c.id === chamadoPendenteAbrir);
      if (alvo) {
        chamadoPendenteAbrir = null;
        if (detectorLista(chamados)) renderLista(chamados);
        abrirModal(alvo.id, chamados);
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, "", window.location.pathname);
        }
        return;
      }
    }

    if (!detectorLista(chamados)) return; // nada mudou desde o último ciclo — evita re-render/flicker

    renderLista(chamados);
    if (chamadoAbertoId) {
      const atualizado = chamados.find((c) => c.id === chamadoAbertoId);
      if (atualizado) renderModal(atualizado);
      else if (!filtros.status) fecharModal(); // finalizado por outro profissional
    }
  }

  function renderLista(chamados) {
    if (!chamados.length) {
      const temFiltroAtivo = Boolean(
        filtros.status || filtros.prioridade || filtros.q || filtros.andar ||
        filtros.leito || filtros.categoria || filtros.periodo
      );
      if (temFiltroAtivo) {
        lista.innerHTML = `
          <div class="estado-vazio">
            <span>Nenhum chamado encontrado com estes filtros.</span>
            <button class="botao botao-fantasma pequeno" id="botaoLimparNoVazio" type="button">Limpar filtros</button>
          </div>`;
        const botao = document.getElementById("botaoLimparNoVazio");
        if (botao) botao.addEventListener("click", limparFiltros);
      } else {
        lista.innerHTML = `
          <div class="estado-vazio estado-vazio-acolhedor">
            <span class="estado-vazio-icone" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.29 1.5 4.04 3 5.5l7 7Z"/></svg>
            </span>
            <strong>Tudo tranquilo por aqui</strong>
            <span>Nenhum chamado ativo no momento. Novas solicitações dos leitos aparecerão automaticamente.</span>
          </div>`;
      }
      return;
    }
    lista.innerHTML = chamados.map(cartaoHtml).join("");
    lista.querySelectorAll(".cartao-chamado-admin").forEach((elCard) => {
      elCard.addEventListener("click", () => abrirModal(parseInt(elCard.dataset.id, 10), chamados));
    });
  }

  function cartaoHtml(c) {
    const classeNovo = idsRecemChegados.has(c.id) ? " cartao-recem-chegado" : "";
    return `
      <button type="button" class="cartao-chamado-admin borda-${c.prioridade}${classeNovo} surgir" data-id="${c.id}">
        <div class="linha-cartao-admin">
          <span class="leito-etiqueta-admin">Leito ${escapeHtml(c.leito)}</span>
          <span class="selo-prioridade selo-${c.prioridade}">${c.prioridade_emoji} ${c.prioridade_label}</span>
        </div>
        <div class="categoria-cartao-admin">${escapeHtml(c.categoria)} — ${escapeHtml(c.subcategoria)}</div>
        <div class="rodape-cartao-admin">
          <span class="selo-status selo-status-${c.status}">${escapeHtml(c.status_label)}</span>
          ${HRG.chipResponsavelHtml(c)}
          ${seloTempoEspera(c)}
        </div>
      </button>
    `;
  }

  // ---------------------------------------------------------------------
  // Modal (detalhe + ações)
  // ---------------------------------------------------------------------
  function abrirModal(id, chamadosConhecidos) {
    if (chamadoAbertoId !== id) {
      atribuicaoAberta = false;
      rascunhoProfissional = "";
    }
    chamadoAbertoId = id;
    fundoModal.classList.add("aberto");
    const chamado = (chamadosConhecidos || []).find((c) => c.id === id);
    if (chamado) renderModal(chamado);
  }

  function fecharModal() {
    clearInterval(timerFinalizar);
    fundoModal.classList.remove("aberto");
    chamadoAbertoId = null;
    atribuicaoAberta = false;
    rascunhoProfissional = "";
  }

  function blocoAtribuicaoHtml() {
    const atalhoProprio = podeSugerirProprioNome
      ? `<button type="button" class="atalho-eu-mesmo" id="botaoUsarMeuNome">Assumir em meu nome (${escapeHtml(usuarioLogadoNome)})</button>`
      : "";
    return `
      <form class="bloco-atribuicao-manual surgir" id="formAtribuirProfissional" novalidate>
        <label class="rotulo-atribuicao-manual" for="inputProfissionalAtendimento">Quem irá atender este chamado?</label>
        <input
          type="text"
          id="inputProfissionalAtendimento"
          class="campo-atribuicao-input"
          maxlength="120"
          autocomplete="off"
          placeholder="Nome do enfermeiro ou técnico de enfermagem"
          value="${escapeHtml(rascunhoProfissional)}"
          required
        >
        <span class="dica-atribuicao-manual">Ex.: Maria Silva. Este nome será registrado no chamado e exibido de forma abreviada ao paciente.</span>
        ${atalhoProprio}
        <div class="acoes-atribuicao-manual">
          <button type="button" class="botao botao-fantasma" id="botaoCancelarAtribuicao">Cancelar</button>
          <button type="submit" class="botao botao-primario" id="botaoConfirmarAssumir">Confirmar atendimento</button>
        </div>
      </form>
    `;
  }

  function renderModal(c) {
    if (c.status !== "pendente") {
      atribuicaoAberta = false;
      rascunhoProfissional = "";
    } else if (atribuicaoAberta) {
      // Se o profissional já está digitando o nome no campo de atribuição,
      // evita reconstruir o DOM em atualizações SSE/relógio em segundo plano
      // (atualiza apenas o selo de tempo de espera).
      const inputAtivo = document.getElementById("inputProfissionalAtendimento");
      if (inputAtivo && modalChamado.dataset.chamadoId === String(c.id)) {
        const esperaEl = document.getElementById("modalTempoEsperaValor");
        if (esperaEl) esperaEl.innerHTML = seloTempoEspera(c);
        return;
      }
    }

    modalChamado.dataset.chamadoId = String(c.id);
    const acoes = [];
    if (c.status === "pendente") {
      if (atribuicaoAberta) {
        acoes.push(blocoAtribuicaoHtml());
      } else {
        acoes.push(`<button type="button" class="botao botao-primario botao-bloco" id="botaoAssumir">Assumir chamado</button>`);
      }
    }
    if (c.status === "em_atendimento") {
      acoes.push(`<button type="button" class="botao botao-sucesso botao-bloco" id="botaoFinalizar">Finalizar atendimento</button>`);
      acoes.push(`<p class="texto-suave" id="avisoTempoMinimo" style="margin:6px 0 0;font-size:.85rem;" hidden></p>`);
    }

    modalChamado.innerHTML = `
      <div class="modal-topo-admin">
        <div>
          <h2>Leito ${escapeHtml(c.leito)}</h2>
          <span class="selo-prioridade selo-${c.prioridade}">${c.prioridade_emoji} ${c.prioridade_label}</span>
          ${c.acima_do_tempo_esperado ? `<span class="selo-atrasado" style="margin-left:6px;">Acima do tempo esperado</span>` : ""}
        </div>
        <button class="fechar-modal" id="botaoFecharModal" aria-label="Fechar">✕</button>
      </div>
      ${HRG.blocoResponsavelModalHtml(c, "Enfermagem")}
      ${HRG.linhaDoTempoModalHtml({
        criadoEm: c.criado_em,
        assumidoEm: c.inicio_atendimento,
        finalizadoEm: c.finalizado_em,
        responsavel: c.profissional_responsavel,
        status: c.status,
      })}
      <div class="bloco-info-admin">
        <div><b>Solicitação:</b> ${escapeHtml(c.categoria)} — ${escapeHtml(c.subcategoria)}</div>
        ${c.detalhe ? `<div><b>Detalhe:</b> ${escapeHtml(c.detalhe)}</div>` : ""}
        <div><b>Status:</b> ${escapeHtml(c.status_label)}</div>
        ${c.atribuido_por && c.atribuido_por !== c.profissional_responsavel ? `<div><b>Registrado por:</b> ${escapeHtml(c.atribuido_por)}</div>` : ""}
        <div><b>Tempo de espera:</b> <span id="modalTempoEsperaValor">${seloTempoEspera(c)}</span></div>
        ${c.tempo_atendimento_min != null ? `<div><b>Tempo de atendimento:</b> ${formatarMinutos(c.tempo_atendimento_min)}</div>` : ""}
        ${c.avaliacao != null ? `<div><b>Avaliação do paciente:</b> ${"★".repeat(c.avaliacao)}${"☆".repeat(5 - c.avaliacao)}</div>` : ""}
      </div>
      <div class="linha-acoes-admin">${acoes.join("")}</div>
    `;

    document.getElementById("botaoFecharModal").addEventListener("click", fecharModal);
    const btnAssumir = document.getElementById("botaoAssumir");
    if (btnAssumir) {
      btnAssumir.addEventListener("click", () => {
        atribuicaoAberta = true;
        const atual = ultimaListaConhecida.find((x) => x.id === c.id) || c;
        renderModal(atual);
        const input = document.getElementById("inputProfissionalAtendimento");
        if (input) input.focus();
      });
    }
    const formAtribuir = document.getElementById("formAtribuirProfissional");
    if (formAtribuir) {
      const input = document.getElementById("inputProfissionalAtendimento");
      const btnConfirmar = document.getElementById("botaoConfirmarAssumir");
      const btnCancelar = document.getElementById("botaoCancelarAtribuicao");
      const btnUsarMeuNome = document.getElementById("botaoUsarMeuNome");

      input.addEventListener("input", () => { rascunhoProfissional = input.value; });
      btnCancelar.addEventListener("click", () => {
        atribuicaoAberta = false;
        rascunhoProfissional = "";
        const atual = ultimaListaConhecida.find((x) => x.id === c.id) || c;
        renderModal(atual);
      });
      if (btnUsarMeuNome) {
        btnUsarMeuNome.addEventListener("click", () => {
          input.value = usuarioLogadoNome;
          rascunhoProfissional = usuarioLogadoNome;
          input.focus();
        });
      }
      formAtribuir.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const nome = (input.value || "").replace(/\s+/g, " ").trim();
        if (nome.length < 2) {
          HRG.toast("Informe o nome do profissional que irá atender o chamado.", "info");
          input.focus();
          return;
        }
        if (!RE_NOME_PROFISSIONAL.test(nome) || /['’.-]{2}/.test(nome) || (nome.match(/\p{L}/gu) || []).length < 2) {
          HRG.toast("Use apenas letras e espaços no nome do profissional (sem números ou símbolos).", "info");
          input.focus();
          return;
        }
        HRG.comBotaoTravado(btnConfirmar, async () => {
          input.disabled = true;
          btnCancelar.disabled = true;
          if (btnUsarMeuNome) btnUsarMeuNome.disabled = true;
          try {
            await assumir(c.id, nome);
          } finally {
            if (document.body.contains(input)) input.disabled = false;
            if (document.body.contains(btnCancelar)) btnCancelar.disabled = false;
            if (btnUsarMeuNome && document.body.contains(btnUsarMeuNome)) btnUsarMeuNome.disabled = false;
          }
        });
      });
    }
    const btnFinalizar = document.getElementById("botaoFinalizar");
    if (btnFinalizar) {
      btnFinalizar.addEventListener("click", () => HRG.comBotaoTravado(btnFinalizar, () => finalizar(c.id)));
      iniciarContagemFinalizar(btnFinalizar, c.segundos_ate_finalizar || 0);
    }
  }

  // Tempo mínimo de atendimento (2 min): o botão "Finalizar" fica bloqueado
  // com contagem regressiva. O servidor é quem decide (devolve 409 se
  // tentarem antes), aqui é só a indicação visual.
  let timerFinalizar = null;
  function iniciarContagemFinalizar(botao, restante) {
    clearInterval(timerFinalizar);
    const aviso = document.getElementById("avisoTempoMinimo");
    const fim = Date.now() + restante * 1000;
    const atualizar = () => {
      const seg = Math.ceil((fim - Date.now()) / 1000);
      if (!document.body.contains(botao)) { clearInterval(timerFinalizar); return; }
      if (seg > 0) {
        botao.disabled = true;
        botao.textContent = `Finalizar atendimento (${Math.floor(seg / 60)}:${String(seg % 60).padStart(2, "0")})`;
        if (aviso) { aviso.hidden = false; aviso.textContent = "Tempo mínimo de atendimento: 2 minutos após assumir o chamado."; }
      } else {
        clearInterval(timerFinalizar);
        botao.disabled = false;
        botao.textContent = "Finalizar atendimento";
        if (aviso) aviso.hidden = true;
      }
    };
    atualizar();
    if (restante > 0) timerFinalizar = setInterval(atualizar, 1000);
  }

  async function assumir(id, profissionalResponsavel) {
    try {
      const { dados } = await HRG.fetchJSON(`/api/enfermagem/chamados/${id}/assumir`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profissional_responsavel: profissionalResponsavel }),
      });
      atribuicaoAberta = false;
      rascunhoProfissional = "";
      HRG.toast(`Chamado atribuído a ${dados.profissional_responsavel || profissionalResponsavel}.`, "sucesso");
      await carregarTudo();
    } catch (err) {
      HRG.toast(err.message, "erro");
      if (err.status === 409) {
        atribuicaoAberta = false;
        rascunhoProfissional = "";
        await carregarTudo();
      }
    }
  }

  async function finalizar(id) {
    try {
      await HRG.fetchJSON(`/api/enfermagem/chamados/${id}/finalizar`, { method: "POST" });
      // Finalizado = sai da Central (vai para o Histórico): fecha o
      // detalhe na hora, sem o profissional precisar clicar em "✕".
      fecharModal();
      HRG.toast("Atendimento finalizado.", "sucesso");
      await carregarTudo();
    } catch (err) {
      HRG.toast(err.message, "erro");
      if (err.status === 409) {
        atribuicaoAberta = false;
        rascunhoProfissional = "";
        await carregarTudo();
      }
    }
  }

  async function carregarTudo() {
    // Depois de assumir/finalizar, os dados realmente mudaram no servidor —
    // o detector de mudança em carregarLista() já percebe isso sozinho
    // (o JSON vindo do servidor é diferente do anterior) e re-renderiza.
    await Promise.all([carregarStats(), carregarLista()]);
  }

  // ---------------------------------------------------------------------
  // Filtros ativos (chips com "×") — reflete o painel avançado + busca.
  // ---------------------------------------------------------------------
  function limparFiltros() {
    filtroBusca.value = ""; filtroAndar.value = ""; filtroLeito.value = "";
    filtroCategoria.value = ""; filtroPeriodo.value = ""; filtroOrdenar.value = "prioridade";
    delete filtros.q; delete filtros.andar; delete filtros.leito;
    delete filtros.categoria; delete filtros.periodo; filtros.ordenar = "";
    renderFiltrosAtivos();
    carregarLista();
  }

  function renderFiltrosAtivos() {
    const rotulos = {
      q: (v) => `Busca: "${v}"`,
      andar: () => `Andar: ${filtroAndar.selectedOptions[0].textContent}`,
      leito: (v) => `Leito: ${v}`,
      categoria: (v) => `Tipo: ${v}`,
      periodo: (v) => ({ hoje: "Hoje", "7dias": "Últimos 7 dias", "30dias": "Últimos 30 dias" }[v] || v),
      ordenar: (v) => (v && v !== "prioridade" ? `Ordenar: ${v === "recentes" ? "Mais recentes" : "Mais antigos"}` : null),
    };
    const camposLimpos = {
      q: () => { filtroBusca.value = ""; delete filtros.q; },
      andar: () => { filtroAndar.value = ""; delete filtros.andar; },
      leito: () => { filtroLeito.value = ""; delete filtros.leito; },
      categoria: () => { filtroCategoria.value = ""; delete filtros.categoria; },
      periodo: () => { filtroPeriodo.value = ""; delete filtros.periodo; },
      ordenar: () => { filtroOrdenar.value = "prioridade"; filtros.ordenar = ""; },
    };

    const ativos = Object.keys(rotulos).filter((chave) => filtros[chave]);
    if (!ativos.length) { filtrosAtivosEl.innerHTML = ""; return; }

    filtrosAtivosEl.innerHTML = ativos.map((chave) => {
      const texto = rotulos[chave](filtros[chave]);
      if (!texto) return "";
      return `<span class="filtro-ativo-chip" data-chave="${chave}">${escapeHtml(texto)}<button type="button" aria-label="Remover filtro">✕</button></span>`;
    }).join("");

    filtrosAtivosEl.querySelectorAll(".filtro-ativo-chip button").forEach((botao) => {
      botao.addEventListener("click", () => {
        const chave = botao.parentElement.dataset.chave;
        if (camposLimpos[chave]) camposLimpos[chave]();
        renderFiltrosAtivos();
        carregarLista();
      });
    });
  }

  // ---------------------------------------------------------------------
  // Ligações de filtro
  // ---------------------------------------------------------------------
  chipsStatus.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      chipsStatus.querySelectorAll(".chip").forEach((c) => c.classList.remove("ativo"));
      chip.classList.add("ativo");
      filtros.status = chip.dataset.status;
      carregarLista();
    });
  });

  chipsPrioridade.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      chipsPrioridade.querySelectorAll(".chip").forEach((c) => c.classList.remove("ativo"));
      chip.classList.add("ativo");
      filtros.prioridade = chip.dataset.prioridade;
      carregarLista();
    });
  });

  botaoFiltrosAvancados.addEventListener("click", () => {
    const abrir = painelFiltrosAvancados.hidden;
    painelFiltrosAvancados.hidden = !abrir;
    botaoFiltrosAvancados.setAttribute("aria-expanded", String(abrir));
  });

  filtroAndar.addEventListener("change", () => { filtros.andar = filtroAndar.value; renderFiltrosAtivos(); carregarLista(); });
  filtroCategoria.addEventListener("change", () => { filtros.categoria = filtroCategoria.value; renderFiltrosAtivos(); carregarLista(); });
  filtroPeriodo.addEventListener("change", () => { filtros.periodo = filtroPeriodo.value; renderFiltrosAtivos(); carregarLista(); });
  filtroOrdenar.addEventListener("change", () => { filtros.ordenar = filtroOrdenar.value; renderFiltrosAtivos(); carregarLista(); });
  filtroLeito.addEventListener("input", HRG.debounce(() => {
    filtros.leito = filtroLeito.value.trim();
    renderFiltrosAtivos();
    carregarLista();
  }, 350));
  filtroBusca.addEventListener("input", HRG.debounce(() => {
    filtros.q = filtroBusca.value.trim();
    renderFiltrosAtivos();
    carregarLista();
  }, 350));

  botaoLimparFiltros.addEventListener("click", limparFiltros);

  fundoModal.addEventListener("click", (e) => { if (e.target === fundoModal) fecharModal(); });
  HRG.fecharComEsc(() => fundoModal.classList.contains("aberto"), fecharModal);

  // ---------------------------------------------------------------------
  // Atualização em tempo real via SSE (/api/enfermagem/eventos): zero
  // requisições quando nada muda. Só faz um refresh suave a cada 60s caso
  // haja chamados ativos na fila (para atualizar tempos de espera/SLA).
  // ---------------------------------------------------------------------
  async function abrirModalPorId(id) {
    const encontrado = ultimaListaConhecida.find((c) => c.id === id);
    if (encontrado) {
      abrirModal(id, ultimaListaConhecida);
      return;
    }
    chamadoPendenteAbrir = id;
    await carregarLista();
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (msg && msg.tipo === "abrir_chamado" && msg.modulo === "enfermagem" && msg.chamado_id) {
        abrirModalPorId(parseInt(msg.chamado_id, 10));
      }
    });
  }

  HRG.ouvirEventos("/api/enfermagem/eventos", carregarTudo, {
    eventos: ["enfermagem"],
    relogioMs: 60000,
    deveAtualizarRelogio: () => ultimaListaConhecida.length > 0,
  });
})();
