// Service Worker mínimo para habilitar instalação como PWA (atalho de app).
// Não faz cache de APIs nem de páginas autenticadas — todo tráfego segue
// direto para a rede, preservando dados em tempo real e regras de sessão.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(fetch(event.request));
});
