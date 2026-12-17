/* ==========================================================================
   HRG — utilitários compartilhados por Enfermagem e Hotelaria.

   Antes, cada uma das 9 páginas de JS reimplementava sua própria cópia de
   `escapeHtml`/`formatarMinutos`, cada `fetch` tratava erro de rede à sua
   maneira (ou nem tratava), e todo `alert()` interrompia a navegação com uma
   caixa de diálogo nativa. Este arquivo concentra essas peças, carregado
   antes do script de cada página (ver enfermagem/base.html e
   hotelaria/base.html) como um objeto global simples `window.HRG` — sem
   bundler, sem módulos ES, no mesmo espírito "script solto" do resto do
   projeto.
   ========================================================================== */
window.HRG = (function () {
  "use strict";

  function escapeHtml(texto) {
    if (texto == null) return "";
    return String(texto)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function obterCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function formatarMinutos(min) {
    if (min == null || Number.isNaN(min)) return "—";
    const total = Math.round(min);
    if (total < 60) return `${total} min`;
    const horas = Math.floor(total / 60);
    const restante = total % 60;
    return `${horas}h ${String(restante).padStart(2, "0")}min`;
  }

  function formatarPercentual(valor) {
    if (valor == null || Number.isNaN(valor)) return "—";
    const sinal = valor > 0 ? "+" : "";
    return `${sinal}${valor}%`;
  }

  function debounce(fn, espera) {
    let temporizador = null;
    return function (...args) {
      clearTimeout(temporizador);
      temporizador = setTimeout(() => fn.apply(this, args), espera);
    };
  }

  // ------------------------------------------------------------------
  // Toast — substitui os `alert()` espalhados pelo código (bloqueiam a
  // tela inteira e são ruins em mobile). `tipo`: "erro" | "sucesso" | "info".
  // ------------------------------------------------------------------
  let containerToast = null;
  function containerDeToast() {
    if (!containerToast) {
      containerToast = document.createElement("div");
      containerToast.className = "hrg-toast-container";
      containerToast.setAttribute("role", "status");
      containerToast.setAttribute("aria-live", "polite");
      document.body.appendChild(containerToast);
    }
    return containerToast;
  }

  function toast(mensagem, tipo) {
    const container = containerDeToast();
    const item = document.createElement("div");
    item.className = `hrg-toast hrg-toast-${tipo || "info"}`;
    item.textContent = mensagem;
    container.appendChild(item);
    // Duplo rAF garante que a transição CSS de entrada realmente anime
    // (o navegador precisa "ver" o estado inicial antes de mudar a classe).
    requestAnimationFrame(() => requestAnimationFrame(() => item.classList.add("hrg-toast-visivel")));
    setTimeout(() => {
      item.classList.remove("hrg-toast-visivel");
      setTimeout(() => item.remove(), 300);
    }, 4500);
  }

  // ------------------------------------------------------------------
  // fetch com timeout e mensagem de erro sempre legível (nunca expõe
  // "Failed to fetch" ou stack técnico ao usuário final).
  // ------------------------------------------------------------------
  async function fetchJSON(url, opcoes) {
    opcoes = opcoes || {};
    const controlador = new AbortController();
    const sinalExterno = opcoes.signal;
    const tempoLimite = setTimeout(() => controlador.abort(), opcoes.timeout || 12000);
    if (sinalExterno) {
      if (sinalExterno.aborted) controlador.abort();
      else sinalExterno.addEventListener("abort", () => controlador.abort());
    }

    const metodo = (opcoes.method || "GET").toUpperCase();
    const headers = Object.assign({}, opcoes.headers || {});
    if (!["GET", "HEAD", "OPTIONS"].includes(metodo)) {
      const token = obterCsrfToken();
      if (token && !headers["X-CSRF-Token"]) {
        headers["X-CSRF-Token"] = token;
      }
    }

    let resp;
    try {
      resp = await fetch(url, { ...opcoes, headers, signal: controlador.signal });
    } catch (e) {
      clearTimeout(tempoLimite);
      if (e.name === "AbortError") {
        const erro = new Error("A solicitação demorou demais. Verifique sua conexão.");
        erro.abortado = true;
        throw erro;
      }
      const erro = new Error("Sem conexão com o servidor. Verifique sua internet e tente novamente.");
      erro.rede = true;
      throw erro;
    }
    clearTimeout(tempoLimite);

    let dados = null;
    try { dados = await resp.json(); } catch (e) { dados = null; }

    if (!resp.ok) {
      const erro = new Error((dados && dados.erro) || "Não foi possível completar a solicitação.");
      erro.status = resp.status;
      erro.dados = dados;
      throw erro;
    }
    return { dados, resposta: resp };
  }

  // Detector simples de "os dados mudaram desde a última vez?" — usado para
  // pular um re-render (e evitar flicker/perda de scroll) quando os dados
  // trazidos pelo servidor forem idênticos aos anteriores.
  function criarDetectorDeMudanca() {
    let ultimoHash = null;
    return function (dados) {
      const hash = JSON.stringify(dados);
      const houveMudanca = hash !== ultimoHash;
      ultimoHash = hash;
      return houveMudanca;
    };
  }

  // Fecha um modal/painel com a tecla Esc — `estaAberto()` decide se o
  // fechamento deve acontecer agora.
  function fecharComEsc(estaAberto, fechar) {
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && estaAberto()) fechar();
    });
  }

  // Trava simples contra duplo-clique/duplo-toque em botões de ação: chama
  // `fn` (que deve devolver uma Promise) e mantém o botão desabilitado
  // enquanto ela não resolve, restaurando o texto original ao final (mesmo
  // em caso de erro).
  async function comBotaoTravado(botao, fn) {
    if (!botao || botao.disabled) return;
    const textoOriginal = botao.textContent;
    botao.disabled = true;
    try {
      await fn();
    } finally {
      botao.disabled = false;
      if (botao.textContent !== textoOriginal) botao.textContent = textoOriginal;
    }
  }

  // ------------------------------------------------------------------
  // Alerta sonoro de novo chamado — usado nas telas de Central (painel
  // operacional). Toca um bipe curto via Web Audio API, sem depender de
  // nenhum arquivo de áudio. Navegadores só liberam som por script depois
  // de alguma interação do usuário na página; `prepararAudio()` (chamada
  // uma vez, abaixo) já deixa isso pronto a partir do primeiro clique/tecla
  // em qualquer tela, para o contexto de áudio já estar liberado quando o
  // primeiro chamado novo realmente chegar.
  // ------------------------------------------------------------------
  let contextoAudio = null;

  function obterContextoAudio() {
    if (!contextoAudio) {
      const Construtor = window.AudioContext || window.webkitAudioContext;
      if (!Construtor) return null;
      try { contextoAudio = new Construtor(); } catch (e) { return null; }
    }
    return contextoAudio;
  }

  function prepararAudio() {
    const desbloquear = () => {
      const ctx = obterContextoAudio();
      if (ctx && ctx.state === "suspended") ctx.resume();
    };
    document.addEventListener("click", desbloquear, { once: true });
    document.addEventListener("keydown", desbloquear, { once: true });
  }
  prepararAudio();

  function tocarAlertaNovoChamado() {
    try {
      const ctx = obterContextoAudio();
      if (!ctx) return;
      if (ctx.state === "suspended") ctx.resume();
      const agora = ctx.currentTime;
      // Dois bipes curtos — mais perceptível que um único tom, sem ser
      // uma sirene contínua.
      [0, 0.16].forEach((atraso) => {
        const osc = ctx.createOscillator();
        const ganho = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = 880;
        ganho.gain.setValueAtTime(0.0001, agora + atraso);
        ganho.gain.exponentialRampToValueAtTime(0.22, agora + atraso + 0.01);
        ganho.gain.exponentialRampToValueAtTime(0.0001, agora + atraso + 0.14);
        osc.connect(ganho);
        ganho.connect(ctx.destination);
        osc.start(agora + atraso);
        osc.stop(agora + atraso + 0.15);
      });
    } catch (e) {
      // Web Audio pode estar bloqueado (política do navegador/ambiente) —
      // nunca deve quebrar a tela por causa disso.
    }
  }

  // Detecta quais chamados de uma lista têm ID nunca visto antes — usado
  // para soar o alerta só quando um chamado realmente novo chega, nunca de
  // novo para o mesmo chamado. Na primeira chamada (tela recém-aberta), só
  // memoriza os IDs já existentes, sem soar alarme por eles.
  function criarDetectorDeNovosChamados() {
    let idsConhecidos = null;
    return function (chamados) {
      const idsAtuais = chamados.map((c) => c.id);
      if (idsConhecidos === null) {
        idsConhecidos = new Set(idsAtuais);
        return [];
      }
      const novos = chamados.filter((c) => !idsConhecidos.has(c.id));
      idsAtuais.forEach((id) => idsConhecidos.add(id));
      return novos;
    };
  }

  // ------------------------------------------------------------------
  // PWA: registra o Service Worker e liga o botão "Instalar aplicativo"
  // quando o navegador disponibiliza `beforeinstallprompt`.
  // ------------------------------------------------------------------
  function inicializarPWA() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
    }

    let eventoInstalacao = null;
    const botoes = () => document.querySelectorAll("[data-instalar-pwa]");
    const containers = () => document.querySelectorAll("[data-instalar-pwa-container]");

    function atualizarVisibilidade(mostrar) {
      botoes().forEach((b) => { b.hidden = !mostrar; });
      containers().forEach((c) => { c.hidden = !mostrar; });
    }

    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      eventoInstalacao = ev;
      atualizarVisibilidade(true);
    });

    window.addEventListener("appinstalled", () => {
      eventoInstalacao = null;
      atualizarVisibilidade(false);
    });

    document.addEventListener("click", async (ev) => {
      const botao = ev.target.closest("[data-instalar-pwa]");
      if (!botao || !eventoInstalacao) return;
      eventoInstalacao.prompt();
      try {
        await eventoInstalacao.userChoice;
      } catch (e) {}
      eventoInstalacao = null;
      atualizarVisibilidade(false);
    });
  }

  // ------------------------------------------------------------------
  // Sidebar responsiva (mobile/tablet) + saudação acolhedora por turno
  // ------------------------------------------------------------------
  function inicializarSidebarMobile() {
    const sidebar = document.querySelector("[data-sidebar]");
    const backdrop = document.querySelector(".sidebar-backdrop");
    const botoesAbrir = document.querySelectorAll("[data-abrir-sidebar]");
    const botoesFechar = document.querySelectorAll("[data-fechar-sidebar]");
    if (!sidebar) return;

    function definirAberta(abrir) {
      sidebar.classList.toggle("aberta", abrir);
      if (backdrop) backdrop.hidden = !abrir;
      botoesAbrir.forEach((b) => b.setAttribute("aria-expanded", String(abrir)));
    }

    botoesAbrir.forEach((b) => b.addEventListener("click", () => definirAberta(!sidebar.classList.contains("aberta"))));
    botoesFechar.forEach((b) => b.addEventListener("click", () => definirAberta(false)));
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && sidebar.classList.contains("aberta")) definirAberta(false);
    });
  }

  function inicializarSidebarDesktop() {
    const app = document.querySelector(".app-admin");
    const botao = document.querySelector("[data-colapsar-sidebar]");
    if (!app || !botao) return;

    const CHAVE = "hrg_sidebar_colapsada";
    function aplicar(colapsada) {
      document.documentElement.classList.toggle("sidebar-colapsada-pref", colapsada);
      app.classList.toggle("sidebar-colapsada", colapsada);
      botao.setAttribute("aria-expanded", String(!colapsada));
      botao.title = colapsada ? "Expandir menu" : "Recolher menu";
      botao.setAttribute("aria-label", colapsada ? "Expandir menu" : "Recolher menu");
    }

    try {
      if (localStorage.getItem(CHAVE) === "1") aplicar(true);
    } catch (e) {}

    botao.addEventListener("click", () => {
      app.classList.add("sidebar-animar");
      const novoEstado = !app.classList.contains("sidebar-colapsada");
      aplicar(novoEstado);
      try { localStorage.setItem(CHAVE, novoEstado ? "1" : "0"); } catch (e) {}
    });
  }

  function inicializarSaudacaoTurno() {
    const els = document.querySelectorAll("[data-saudacao-turno]");
    if (!els.length) return;
    const hora = new Date().getHours();
    const saudacao = hora < 12 ? "Bom dia" : (hora < 18 ? "Boa tarde" : "Boa noite");
    els.forEach((el) => { el.textContent = saudacao; });
  }

  function inicializarUI() {
    inicializarSidebarMobile();
    inicializarSidebarDesktop();
    inicializarSaudacaoTurno();
    inicializarPWA();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", inicializarUI);
  } else {
    inicializarUI();
  }

  // ------------------------------------------------------------------
  // Componentes visuais compartilhados: SLA, contagem regressiva e trilha
  // ------------------------------------------------------------------
  const LIMIAR_ALERTA_SLA = 0.7;

  function seloTempoEspera(c, opcoes) {
    const cfg = opcoes || {};
    let nivel = "ok";
    if (c.acima_do_tempo_esperado) {
      nivel = "atrasado";
    } else if (
      c.sla_min &&
      c.tempo_espera_min >= c.sla_min * LIMIAR_ALERTA_SLA &&
      (!cfg.somentePendenteAlerta || c.status === "pendente")
    ) {
      nivel = "alerta";
    }
    const meta = c.sla_min != null ? ` <span class="meta-tempo">/ meta ${Math.round(c.sla_min)}min</span>` : "";
    return `<span class="selo-tempo selo-tempo-${nivel}">⏱ ${formatarMinutos(c.tempo_espera_min)}${meta}</span>`;
  }

  // Contagem regressiva visual do tempo mínimo de atendimento (2 min).
  // O servidor é quem valida a regra (devolve 409 se tentarem antes).
  function criarContadorFinalizar() {
    let timer = null;
    function parar() {
      if (timer) { clearInterval(timer); timer = null; }
    }
    function iniciar(botao, restante, avisoEl) {
      parar();
      const aviso = avisoEl || document.getElementById("avisoTempoMinimo");
      const fim = Date.now() + (restante || 0) * 1000;
      const atualizar = () => {
        const seg = Math.ceil((fim - Date.now()) / 1000);
        if (!document.body.contains(botao)) { parar(); return; }
        if (seg > 0) {
          botao.disabled = true;
          botao.textContent = `Finalizar atendimento (${Math.floor(seg / 60)}:${String(seg % 60).padStart(2, "0")})`;
          if (aviso) { aviso.hidden = false; aviso.textContent = "Tempo mínimo de atendimento: 2 minutos após assumir o chamado."; }
        } else {
          parar();
          botao.disabled = false;
          botao.textContent = "Finalizar atendimento";
          if (aviso) aviso.hidden = true;
        }
      };
      atualizar();
      if (restante > 0) timer = setInterval(atualizar, 1000);
    }
    return { iniciar, parar };
  }

  function trilhaStatusHtml(passos, statusAtual) {
    const ordemAtual = passos.findIndex((p) => p.chave === statusAtual);
    return passos.map((p, i) => {
      let classe = "";
      if (i < ordemAtual) classe = "concluido";
      else if (i === ordemAtual) classe = "ativo";
      const numero = i < ordemAtual ? "✓" : i + 1;
      const linha = i < passos.length - 1
        ? `<div class="linha-status ${i < ordemAtual ? "preenchida" : ""}"></div>`
        : "";
      return `
        <div class="passo-status ${classe}">
          <div class="bola">${numero}</div>
          <span class="rotulo-passo">${escapeHtml(p.rotulo)}</span>
        </div>
        ${linha}
      `;
    }).join("");
  }

  // ------------------------------------------------------------------
  // Componentes visuais compartilhados: profissional responsável + linha do tempo
  // ------------------------------------------------------------------
  function cartaoProfissionalPacienteHtml(c, opcoes) {
    if (!c || !c.profissional_paciente) return "";
    const cfg = opcoes || {};
    const equipe = cfg.equipe || "Equipe";
    const objeto = cfg.objeto || "atendimento";
    const horaInicio = cfg.horaInicio || "";
    const finalizado = c.status === "finalizado";
    const iniciais = escapeHtml(c.profissional_iniciais || "EQ");
    const nome = escapeHtml(c.profissional_paciente);

    if (finalizado) {
      return `
        <div class="cartao-profissional-paciente concluido">
          <span class="prof-avatar">${iniciais}</span>
          <div class="prof-texto">
            <strong>Atendimento realizado por ${nome}</strong>
            <span>${escapeHtml(equipe)}</span>
          </div>
        </div>
      `;
    }

    const desdeTexto = horaInicio ? ` · desde às ${escapeHtml(horaInicio)}` : "";
    return `
      <div class="cartao-profissional-paciente ativo">
        <span class="prof-avatar">${iniciais}</span>
        <div class="prof-texto">
          <div class="prof-badge-ativo"><span class="prof-pulso"></span> Em atendimento</div>
          <strong>${nome} assumiu o seu ${escapeHtml(objeto)}</strong>
          <span>${escapeHtml(equipe)}${desdeTexto}</span>
        </div>
      </div>
    `;
  }

  function chipResponsavelHtml(c) {
    if (!c || !c.profissional_responsavel) return "";
    const iniciais = escapeHtml(c.profissional_iniciais || "EQ");
    const nome = escapeHtml(c.profissional_responsavel);
    return `<span class="chip-responsavel" title="Responsável: ${nome}"><span class="chip-responsavel-avatar">${iniciais}</span><span class="chip-responsavel-nome">${nome}</span></span>`;
  }

  function blocoResponsavelModalHtml(c, area) {
    if (!c || !c.profissional_responsavel) return "";
    const iniciais = escapeHtml(c.profissional_iniciais || "EQ");
    const nome = escapeHtml(c.profissional_responsavel);
    return `
      <div class="bloco-responsavel-modal">
        <span class="prof-avatar prof-avatar-sm">${iniciais}</span>
        <div class="bloco-responsavel-meta">
          <span class="bloco-responsavel-rotulo">Responsável pelo atendimento</span>
          <strong>${nome}</strong>
        </div>
        ${area ? `<span class="bloco-responsavel-area">${escapeHtml(area)}</span>` : ""}
      </div>
    `;
  }

  function linhaDoTempoModalHtml(dados) {
    const aberto = dados.criadoEm || "—";
    const assumido = dados.assumidoEm || null;
    const finalizado = dados.finalizadoEm || null;
    const responsavel = dados.responsavel ? ` · ${escapeHtml(dados.responsavel)}` : "";

    const estadoAssumido = finalizado ? "concluido" : (assumido ? "ativo" : "pendente");
    const estadoFinalizado = finalizado ? "concluido" : "pendente";

    return `
      <div class="mini-timeline" aria-label="Linha do tempo do chamado">
        <div class="tl-passo concluido">
          <span class="tl-ponto"></span>
          <div class="tl-corpo">
            <span class="tl-titulo">Aberto</span>
            <span class="tl-hora">${escapeHtml(aberto)}</span>
          </div>
        </div>
        <div class="tl-passo ${estadoAssumido}">
          <span class="tl-ponto"></span>
          <div class="tl-corpo">
            <span class="tl-titulo">Assumido${assumido ? responsavel : ""}</span>
            <span class="tl-hora">${assumido ? escapeHtml(assumido) : "Aguardando equipe"}</span>
          </div>
        </div>
        <div class="tl-passo ${estadoFinalizado}">
          <span class="tl-ponto"></span>
          <div class="tl-corpo">
            <span class="tl-titulo">Finalizado</span>
            <span class="tl-hora">${finalizado ? escapeHtml(finalizado) : "Em aberto"}</span>
          </div>
        </div>
      </div>
    `;
  }

  // ------------------------------------------------------------------
  // Tempo real orientado a eventos via Server-Sent Events (EventSource).
  // Mantém 1 única conexão silenciosa (zero polling constante na rede) e só
  // executa `callback` quando chega um evento do servidor. Fecha ao ocultar
  // a aba, reconecta ao voltar e usa polling lento (30s) apenas como fallback
  // temporário se a conexão SSE cair.
  // ------------------------------------------------------------------
  function ouvirEventos(url, callback, opcoes) {
    const cfg = opcoes || {};
    const eventos = cfg.eventos || ["message"];
    const debounceMs = cfg.debounceMs != null ? cfg.debounceMs : 120;
    const fallbackMs = cfg.fallbackMs != null ? cfg.fallbackMs : 30000;
    const relogioMs = cfg.relogioMs || 0;
    const deveAtualizarRelogio = cfg.deveAtualizarRelogio || null;

    let fonte = null;
    let parado = false;
    let jaConectou = false;
    let teveErro = false;
    let emAndamento = false;
    let pendente = false;
    let timerDebounce = null;
    let timerFallback = null;
    let timerRelogio = null;

    async function executar() {
      if (parado || document.hidden) return;
      if (emAndamento) { pendente = true; return; }
      emAndamento = true;
      try {
        await callback();
      } finally {
        emAndamento = false;
        if (pendente && !parado && !document.hidden) {
          pendente = false;
          executar();
        }
      }
    }

    function agendarExecucao() {
      clearTimeout(timerDebounce);
      timerDebounce = setTimeout(executar, debounceMs);
    }

    function pararFallback() {
      if (timerFallback) { clearInterval(timerFallback); timerFallback = null; }
    }

    function iniciarFallback() {
      if (parado || timerFallback || !fallbackMs) return;
      timerFallback = setInterval(executar, fallbackMs);
    }

    function desconectar() {
      if (fonte) {
        try { fonte.close(); } catch (e) {}
        fonte = null;
      }
      pararFallback();
    }

    function conectar() {
      if (parado || document.hidden || fonte) return;
      if (typeof EventSource === "undefined") {
        iniciarFallback();
        return;
      }
      try {
        fonte = new EventSource(url);
      } catch (e) {
        iniciarFallback();
        return;
      }

      eventos.forEach((nomeEvento) => {
        fonte.addEventListener(nomeEvento, agendarExecucao);
      });

      fonte.onopen = () => {
        const eraReconexao = jaConectou && teveErro;
        jaConectou = true;
        teveErro = false;
        pararFallback();
        if (eraReconexao) agendarExecucao();
      };

      fonte.onerror = () => {
        teveErro = true;
        iniciarFallback();
      };
    }

    function aoMudarVisibilidade() {
      if (parado) return;
      if (document.hidden) {
        desconectar();
      } else {
        conectar();
        executar();
      }
    }

    document.addEventListener("visibilitychange", aoMudarVisibilidade);
    window.addEventListener("beforeunload", desconectar);

    if (relogioMs > 0) {
      timerRelogio = setInterval(() => {
        if (parado || document.hidden) return;
        if (!deveAtualizarRelogio || deveAtualizarRelogio()) executar();
      }, relogioMs);
    }

    if (cfg.executarInicial !== false) executar();
    conectar();

    return {
      disparar: agendarExecucao,
      parar() {
        parado = true;
        clearTimeout(timerDebounce);
        if (timerRelogio) { clearInterval(timerRelogio); timerRelogio = null; }
        desconectar();
        document.removeEventListener("visibilitychange", aoMudarVisibilidade);
        window.removeEventListener("beforeunload", desconectar);
      },
    };
  }

  return {
    escapeHtml,
    formatarMinutos,
    formatarPercentual,
    debounce,
    toast,
    fetchJSON,
    ouvirEventos,
    criarDetectorDeMudanca,
    fecharComEsc,
    comBotaoTravado,
    tocarAlertaNovoChamado,
    criarDetectorDeNovosChamados,
    seloTempoEspera,
    criarContadorFinalizar,
    trilhaStatusHtml,
    cartaoProfissionalPacienteHtml,
    chipResponsavelHtml,
    blocoResponsavelModalHtml,
    linhaDoTempoModalHtml,
  };
})();
