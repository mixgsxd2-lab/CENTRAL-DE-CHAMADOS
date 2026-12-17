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

  function toast(mensagem, tipo, opcoes) {
    const cfg = opcoes || {};
    const container = containerDeToast();
    const item = document.createElement(cfg.aoClicar ? "button" : "div");
    if (cfg.aoClicar) item.type = "button";
    item.className = `hrg-toast hrg-toast-${tipo || "info"}${cfg.aoClicar ? " hrg-toast-clicavel" : ""}`;
    item.textContent = mensagem;
    if (cfg.aoClicar) {
      item.addEventListener("click", () => {
        item.remove();
        cfg.aoClicar();
      });
    }
    container.appendChild(item);
    // Duplo rAF garante que a transição CSS de entrada realmente anime
    // (o navegador precisa "ver" o estado inicial antes de mudar a classe).
    requestAnimationFrame(() => requestAnimationFrame(() => item.classList.add("hrg-toast-visivel")));
    setTimeout(() => {
      item.classList.remove("hrg-toast-visivel");
      setTimeout(() => item.remove(), 300);
    }, cfg.duracaoMs || 4500);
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

  // ------------------------------------------------------------------
  // Polling "educado": pausa quando a aba não está visível (economiza
  // requisições em telas deixadas abertas por horas na Central/TV) e nunca
  // deixa duas execuções de `fn` rodarem sobrepostas.
  // ------------------------------------------------------------------
  function pollWhileVisible(fn, intervaloMs) {
    let executando = false;
    let ativo = true;

    async function tick() {
      if (!ativo || document.hidden || executando) return;
      executando = true;
      try {
        await fn();
      } finally {
        executando = false;
      }
    }

    function aoMudarVisibilidade() {
      if (!document.hidden) tick();
    }

    const idIntervalo = setInterval(tick, intervaloMs);
    document.addEventListener("visibilitychange", aoMudarVisibilidade);
    tick();

    return {
      parar() {
        ativo = false;
        clearInterval(idIntervalo);
        document.removeEventListener("visibilitychange", aoMudarVisibilidade);
      },
    };
  }

  // Detector simples de "os dados mudaram desde a última vez?" — usado para
  // pular um re-render (e evitar flicker/perda de scroll) quando o polling
  // trouxe exatamente o mesmo resultado de antes.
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

  const CHAVE_SOM_SILENCIADO = "hrg_som_silenciado";

  function somEstaSilenciado() {
    try { return localStorage.getItem(CHAVE_SOM_SILENCIADO) === "1"; } catch (e) { return false; }
  }

  function definirSomSilenciado(silenciado) {
    try { localStorage.setItem(CHAVE_SOM_SILENCIADO, silenciado ? "1" : "0"); } catch (e) {}
  }

  function tocarAlertaNovoChamado(prioridade, forcar) {
    if (!forcar && somEstaSilenciado()) return;
    try {
      const ctx = obterContextoAudio();
      if (!ctx) return;
      if (ctx.state === "suspended") ctx.resume();
      const agora = ctx.currentTime;

      // Padrões sonoros distintos por criticidade para reconhecimento imediato no plantão:
      // - critica: 3 bipes urgentes alternando 988 Hz / 1175 Hz
      // - media (ou padrão/Hotelaria): 2 bipes equilibrados em 880 Hz
      // - baixa: 1 toque suave em 660 Hz
      let sequencia;
      if (prioridade === "critica") {
        sequencia = [
          { atraso: 0, freq: 988, dur: 0.14, ganho: 0.28 },
          { atraso: 0.17, freq: 1175, dur: 0.14, ganho: 0.28 },
          { atraso: 0.34, freq: 988, dur: 0.18, ganho: 0.3 },
        ];
      } else if (prioridade === "baixa") {
        sequencia = [
          { atraso: 0, freq: 660, dur: 0.16, ganho: 0.18 },
        ];
      } else {
        sequencia = [
          { atraso: 0, freq: 880, dur: 0.14, ganho: 0.22 },
          { atraso: 0.16, freq: 880, dur: 0.14, ganho: 0.22 },
        ];
      }

      sequencia.forEach((nota) => {
        const osc = ctx.createOscillator();
        const ganho = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = nota.freq;
        ganho.gain.setValueAtTime(0.0001, agora + nota.atraso);
        ganho.gain.exponentialRampToValueAtTime(nota.ganho, agora + nota.atraso + 0.01);
        ganho.gain.exponentialRampToValueAtTime(0.0001, agora + nota.atraso + nota.dur);
        osc.connect(ganho);
        ganho.connect(ctx.destination);
        osc.start(agora + nota.atraso);
        osc.stop(agora + nota.atraso + nota.dur + 0.01);
      });
    } catch (e) {
      // Web Audio pode estar bloqueado (política do navegador/ambiente) —
      // nunca deve quebrar a tela por causa disso.
    }
  }

  function vibrarAlerta(prioridade) {
    try {
      if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
      const padroes = {
        critica: [300, 120, 300, 120, 500],
        media: [200, 100, 200],
        baixa: [150],
      };
      navigator.vibrate(padroes[prioridade] || padroes.media);
    } catch (e) {}
  }

  let tituloOriginalPagina = null;
  function atualizarBadgeApp(total) {
    const n = Math.max(0, parseInt(total, 10) || 0);
    if (tituloOriginalPagina === null) tituloOriginalPagina = document.title;
    document.title = n > 0 ? `(${n}) ${tituloOriginalPagina}` : tituloOriginalPagina;
    try {
      if (typeof navigator !== "undefined") {
        if (n > 0 && typeof navigator.setAppBadge === "function") navigator.setAppBadge(n).catch(() => {});
        else if (n === 0 && typeof navigator.clearAppBadge === "function") navigator.clearAppBadge().catch(() => {});
      }
    } catch (e) {}
  }

  function notificarNovoChamado(opcoes) {
    const cfg = opcoes || {};
    const prioridade = cfg.prioridade || "media";
    tocarAlertaNovoChamado(prioridade);
    vibrarAlerta(prioridade);
    if (cfg.mensagem) {
      toast(cfg.mensagem, prioridade === "critica" ? "alerta-critico" : "info", {
        aoClicar: cfg.aoClicar,
        duracaoMs: prioridade === "critica" ? 7000 : 5000,
      });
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
  // Menu de usuário no Header (dropdown acessível: clique fora / Esc)
  // ------------------------------------------------------------------
  function inicializarMenuUsuario() {
    const menus = document.querySelectorAll("[data-menu-usuario]");
    if (!menus.length) return;

    function fecharTodos() {
      menus.forEach((menu) => {
        const trigger = menu.querySelector(".usuario-trigger");
        const dropdown = menu.querySelector(".usuario-dropdown");
        if (trigger) trigger.setAttribute("aria-expanded", "false");
        if (dropdown) dropdown.hidden = true;
      });
    }

    menus.forEach((menu) => {
      const trigger = menu.querySelector(".usuario-trigger");
      const dropdown = menu.querySelector(".usuario-dropdown");
      if (!trigger || !dropdown) return;

      trigger.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const abrir = dropdown.hidden;
        fecharTodos();
        dropdown.hidden = !abrir;
        trigger.setAttribute("aria-expanded", String(abrir));
      });
    });

    document.addEventListener("click", (ev) => {
      if (!ev.target.closest("[data-menu-usuario]")) fecharTodos();
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") fecharTodos();
    });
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

  // ------------------------------------------------------------------
  // Notificações Push (Web Push VAPID + Notification API + Som/Vibração)
  // ------------------------------------------------------------------
  function base64UrlParaUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = window.atob(base64);
    const saida = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) saida[i] = raw.charCodeAt(i);
    return saida;
  }

  function ehIosSemPwa() {
    const ua = navigator.userAgent || "";
    const ehIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const standalone = Boolean(window.navigator.standalone) || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    return ehIos && !standalone;
  }

  function inicializarNotificacoesAdmin() {
    const appAdmin = document.querySelector(".app-admin[data-push-modulo]");
    if (!appAdmin) return;
    const modulo = appAdmin.dataset.pushModulo;
    if (modulo !== "enfermagem" && modulo !== "hotelaria") return;
    const apiBase = modulo === "hotelaria" ? "/hotelaria/api/push" : "/api/enfermagem/push";

    const botoesPush = () => document.querySelectorAll("[data-alternar-push]");
    const botoesTestar = () => document.querySelectorAll("[data-testar-notificacao]");
    const botoesSom = () => document.querySelectorAll("[data-alternar-som]");
    const bannerPush = document.querySelector("[data-banner-push]");
    const botaoFecharBanner = document.querySelector("[data-fechar-banner-push]");
    const CHAVE_BANNER_OCULTO = `hrg_banner_push_oculto_${modulo}`;

    let configServidor = { habilitado: false, vapid_public_key: null };
    let inscricaoAtual = null;

    function atualizarBotoesSom() {
      const silenciado = somEstaSilenciado();
      botoesSom().forEach((b) => {
        b.classList.toggle("silenciado", silenciado);
        b.setAttribute("aria-pressed", String(!silenciado));
        const texto = b.querySelector("span");
        if (texto) texto.textContent = silenciado ? "Som silenciado" : "Som ativo";
        b.title = silenciado ? "Ativar alerta sonoro" : "Silenciar alerta sonoro";
      });
    }

    function atualizarEstadoVisual() {
      const suportaNotif = "Notification" in window;
      const permissao = suportaNotif ? Notification.permission : "unsupported";
      const ativo = permissao === "granted" && (Boolean(inscricaoAtual) || !configServidor.habilitado);

      botoesPush().forEach((b) => {
        b.classList.toggle("ativo", ativo);
        b.setAttribute("aria-pressed", String(ativo));
        const texto = b.querySelector("span");
        if (permissao === "denied") {
          if (texto) texto.textContent = "Notificações bloqueadas";
          b.title = "Libere as notificações nas configurações do navegador";
        } else if (ativo) {
          if (texto) texto.textContent = "Notificações ativas";
          b.title = "Clique para desativar notificações neste dispositivo";
        } else {
          if (texto) texto.textContent = "Ativar notificações";
          b.title = "Ativar alertas push, som e vibração neste dispositivo";
        }
      });

      botoesTestar().forEach((b) => {
        b.hidden = !(ativo || permissao === "granted");
      });

      if (bannerPush) {
        let ocultoPref = false;
        try { ocultoPref = localStorage.getItem(CHAVE_BANNER_OCULTO) === "1"; } catch (e) {}
        const deveMostrar = !ativo && !ocultoPref && permissao !== "denied" && (suportaNotif || ehIosSemPwa());
        bannerPush.hidden = !deveMostrar;
      }
    }

    async function obterRegistroSW() {
      if (!("serviceWorker" in navigator)) return null;
      try {
        return await navigator.serviceWorker.ready;
      } catch (e) {
        return null;
      }
    }

    async function sincronizarInscricaoExistente() {
      try {
        const { dados } = await fetchJSON(`${apiBase}/config`);
        configServidor = dados || configServidor;
      } catch (e) {
        configServidor = { habilitado: false, vapid_public_key: null };
      }

      if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window && Notification.permission === "granted") {
        const reg = await obterRegistroSW();
        if (reg && reg.pushManager) {
          try {
            const sub = await reg.pushManager.getSubscription();
            if (sub) {
              inscricaoAtual = sub;
              if (configServidor.habilitado) {
                fetchJSON(`${apiBase}/inscrever`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(sub.toJSON()),
                }).catch(() => {});
              }
            }
          } catch (e) {}
        }
      }
      atualizarEstadoVisual();
    }

    async function ativarNotificacoes() {
      if (ehIosSemPwa()) {
        toast("No iPhone/iPad: toque em Compartilhar → Adicionar à Tela de Início e abra o aplicativo para ativar notificações.", "info", { duracaoMs: 7500 });
        return;
      }
      if (!("Notification" in window)) {
        toast("Este navegador não suporta notificações nativas.", "erro");
        return;
      }
      if (Notification.permission === "denied") {
        toast("Notificações bloqueadas neste navegador. Libere nas configurações do site.", "erro");
        return;
      }

      const permissao = await Notification.requestPermission();
      if (permissao !== "granted") {
        atualizarEstadoVisual();
        toast("Permissão de notificações não concedida.", "info");
        return;
      }

      if (configServidor.habilitado && configServidor.vapid_public_key && "serviceWorker" in navigator && "PushManager" in window) {
        const reg = await obterRegistroSW();
        if (reg && reg.pushManager) {
          try {
            let sub = await reg.pushManager.getSubscription();
            if (!sub) {
              sub = await reg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: base64UrlParaUint8Array(configServidor.vapid_public_key),
              });
            }
            await fetchJSON(`${apiBase}/inscrever`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(sub.toJSON()),
            });
            inscricaoAtual = sub;
            atualizarEstadoVisual();
            tocarAlertaNovoChamado("media", true);
            vibrarAlerta("media");
            toast("Notificações push ativadas neste dispositivo.", "sucesso");
            return;
          } catch (err) {
            toast(err.message || "Não foi possível registrar o push neste dispositivo.", "erro");
            atualizarEstadoVisual();
            return;
          }
        }
      }

      atualizarEstadoVisual();
      tocarAlertaNovoChamado("media", true);
      vibrarAlerta("media");
      toast("Alertas sonoros, visuais e de vibração ativados.", "sucesso");
    }

    async function desativarNotificacoes(silencioso) {
      const sub = inscricaoAtual;
      inscricaoAtual = null;
      if (sub) {
        try {
          await fetchJSON(`${apiBase}/desinscrever`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: sub.endpoint }),
            timeout: 2000,
          });
        } catch (e) {}
        try { await sub.unsubscribe(); } catch (e) {}
      }
      atualizarEstadoVisual();
      if (!silencioso) toast("Notificações push desativadas neste dispositivo.", "info");
    }

    async function testarNotificacao() {
      tocarAlertaNovoChamado("critica", true);
      vibrarAlerta("critica");

      if (configServidor.habilitado && inscricaoAtual) {
        try {
          await fetchJSON(`${apiBase}/testar`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: inscricaoAtual.endpoint }),
          });
          toast("Notificação push de teste enviada!", "sucesso");
          return;
        } catch (err) {
          toast(err.message || "Não foi possível enviar o push de teste.", "erro");
          return;
        }
      }

      // Fallback local (ex.: ambiente de desenvolvimento sem chaves VAPID)
      if ("Notification" in window && Notification.permission === "granted") {
        const reg = await obterRegistroSW();
        const titulo = `🔔 Teste de alerta · ${modulo === "hotelaria" ? "Hotelaria" : "Enfermagem"}`;
        const opcoes = {
          body: "Som, vibração e alerta visual funcionando neste dispositivo.",
          icon: "/static/img/pwa-icon-192.png",
          badge: "/static/img/pwa-icon-192.png",
          tag: `teste-local-${modulo}`,
          vibrate: [300, 120, 300, 120, 500],
          data: { url: modulo === "hotelaria" ? "/hotelaria/central" : "/enfermagem/central", modulo },
        };
        if (reg && typeof reg.showNotification === "function") {
          await reg.showNotification(titulo, opcoes);
        } else {
          try { new Notification(titulo, opcoes); } catch (e) {}
        }
        toast("Alerta de teste disparado (som + vibração + notificação).", "sucesso");
      } else {
        toast("Alerta de teste disparado (som + vibração).", "info");
      }
    }

    botoesSom().forEach((b) => {
      b.addEventListener("click", () => {
        const novoEstado = !somEstaSilenciado();
        definirSomSilenciado(novoEstado);
        atualizarBotoesSom();
        if (!novoEstado) tocarAlertaNovoChamado("baixa", true);
      });
    });

    botoesPush().forEach((b) => {
      b.addEventListener("click", () => {
        const permissao = "Notification" in window ? Notification.permission : "unsupported";
        const ativo = permissao === "granted" && Boolean(inscricaoAtual);
        if (ativo) desativarNotificacoes(false);
        else ativarNotificacoes();
      });
    });

    botoesTestar().forEach((b) => {
      b.addEventListener("click", () => comBotaoTravado(b, testarNotificacao));
    });

    if (botaoFecharBanner && bannerPush) {
      botaoFecharBanner.addEventListener("click", () => {
        bannerPush.hidden = true;
        try { localStorage.setItem(CHAVE_BANNER_OCULTO, "1"); } catch (e) {}
      });
    }

    // Ao fazer logout, desinscreve automaticamente o dispositivo para que um
    // celular deslogado não continue recebendo alertas push de chamados.
    document.querySelectorAll(".sidebar-sair-form").forEach((form) => {
      form.addEventListener("submit", async (ev) => {
        if (!inscricaoAtual || form.dataset.pushDesinscrito === "1") return;
        ev.preventDefault();
        form.dataset.pushDesinscrito = "1";
        await desativarNotificacoes(true);
        form.submit();
      });
    });

    atualizarBotoesSom();
    sincronizarInscricaoExistente();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      inicializarMenuUsuario();
      inicializarSidebarMobile();
      inicializarSidebarDesktop();
      inicializarSaudacaoTurno();
      inicializarPWA();
      inicializarNotificacoesAdmin();
    });
  } else {
    inicializarMenuUsuario();
    inicializarSidebarMobile();
    inicializarSidebarDesktop();
    inicializarSaudacaoTurno();
    inicializarPWA();
    inicializarNotificacoesAdmin();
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
    pollWhileVisible,
    ouvirEventos,
    criarDetectorDeMudanca,
    fecharComEsc,
    comBotaoTravado,
    tocarAlertaNovoChamado,
    vibrarAlerta,
    atualizarBadgeApp,
    notificarNovoChamado,
    criarDetectorDeNovosChamados,
    cartaoProfissionalPacienteHtml,
    chipResponsavelHtml,
    blocoResponsavelModalHtml,
    linhaDoTempoModalHtml,
  };
})();
