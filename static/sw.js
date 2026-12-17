// Service Worker da Central de Chamados — PWA + Notificações Web Push.
// Não faz cache de APIs nem de páginas autenticadas — todo tráfego HTTP segue
// direto para a rede, preservando dados em tempo real e regras de sessão.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function urlInternaSegura(valor, padrao) {
  if (typeof valor !== "string") return padrao;
  const v = valor.trim();
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.includes("\\")) {
    return padrao;
  }
  return v;
}

function padraoVibracaoSeguro(valor, padrao) {
  if (!Array.isArray(valor) || !valor.length || valor.length > 10) return padrao;
  const limpo = valor.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 2000);
  return limpo.length ? limpo : padrao;
}

self.addEventListener("push", (event) => {
  let dados = {};
  if (event.data) {
    try {
      dados = event.data.json() || {};
    } catch (e) {
      dados = { corpo: event.data.text() };
    }
  }

  const modulo = dados.modulo === "hotelaria" ? "hotelaria" : "enfermagem";
  const urlPadrao = modulo === "hotelaria" ? "/hotelaria/central" : "/enfermagem/central";
  const url = urlInternaSegura(dados.url, urlPadrao);
  const titulo = typeof dados.titulo === "string" && dados.titulo.trim()
    ? dados.titulo.trim().slice(0, 120)
    : "Central de Chamados — Hospital Rio Grande";
  const corpo = typeof dados.corpo === "string" && dados.corpo.trim()
    ? dados.corpo.trim().slice(0, 220)
    : "Novo chamado recebido.";
  const tag = typeof dados.tag === "string" && dados.tag.trim()
    ? dados.tag.trim().slice(0, 80)
    : `hrg-${modulo}`;
  const vibrate = padraoVibracaoSeguro(dados.vibrate, [200, 100, 200]);
  const eTeste = Boolean(dados.teste);

  const opcoes = {
    body: corpo,
    icon: "/static/img/pwa-icon-192.png",
    badge: "/static/img/pwa-icon-192.png",
    tag,
    renotify: true,
    vibrate,
    requireInteraction: Boolean(dados.requireInteraction),
    data: {
      url,
      modulo,
      chamado_id: typeof dados.chamado_id === "number" ? dados.chamado_id : null,
    },
  };

  event.waitUntil((async () => {
    const janelas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const centralFocada = janelas.find((c) => (
      c.visibilityState === "visible" &&
      c.focused &&
      typeof c.url === "string" &&
      c.url.includes(urlPadrao)
    ));

    // Se a Central do módulo já está aberta e focada na tela (e não é teste),
    // o alerta sonoro + vibração + toast em primeiro plano via SSE já cuida.
    if (centralFocada && !eTeste) {
      return;
    }
    await self.registration.showNotification(titulo, opcoes);
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const modulo = data.modulo === "hotelaria" ? "hotelaria" : "enfermagem";
  const urlPadrao = modulo === "hotelaria" ? "/hotelaria/central" : "/enfermagem/central";
  const urlDestino = urlInternaSegura(data.url, urlPadrao);
  const chamadoId = typeof data.chamado_id === "number" ? data.chamado_id : null;

  event.waitUntil((async () => {
    const janelas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const naCentral = janelas.find((c) => typeof c.url === "string" && c.url.includes(urlPadrao));
    if (naCentral) {
      await naCentral.focus();
      if (chamadoId != null) {
        naCentral.postMessage({ tipo: "abrir_chamado", modulo, chamado_id: chamadoId });
      }
      return;
    }

    const qualquerDoApp = janelas.find((c) => typeof c.url === "string" && c.url.startsWith(self.location.origin));
    if (qualquerDoApp && "navigate" in qualquerDoApp) {
      await qualquerDoApp.focus();
      await qualquerDoApp.navigate(urlDestino);
      return;
    }

    await self.clients.openWindow(urlDestino);
  })());
});
