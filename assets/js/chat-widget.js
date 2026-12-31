/**
 * Chat Widget — Portfolio Conversational Agent
 * Vanilla JS IIFE — zero dependencies
 * Requirements: 1.x, 5.x, 6.x, 7.x, 8.x
 */
(function ChatWidget() {
  'use strict';

  // ─── Config ────────────────────────────────────────────────────────────────

  /** @type {string} */
  const ENDPOINT =
    (typeof window !== 'undefined' && window.__CHAT_ENDPOINT__)
      ? window.__CHAT_ENDPOINT__
      : 'https://YOUR_SUPABASE_PROJECT.supabase.co/functions/v1/chat';

  /** @type {string} — public Supabase anon key, safe to embed in the frontend */
  const ANON_KEY =
    (typeof window !== 'undefined' && window.__CHAT_ANON_KEY__)
      ? window.__CHAT_ANON_KEY__
      : '';

  /** @readonly */
  // `requestTimeoutMs` was 8000, which is under 5x the measured p50 and leaves
  // nothing for a cold isolate boot — the Edge Function's own `response_time_ms`
  // starts inside the handler, so boot time is invisible in the logs but very
  // much counted here. Deployed latency, over the last 45 logged requests:
  // p50 ~1.2s, max 2.2s.
  const CONFIG = Object.freeze({
    maxMessages:       20,
    requestTimeoutMs:  20000,
    retryDelaysMs:     [1000, 2000],
    maxPendingReports: 5,
    historyTurns:      3,
    historyChars:      600,
    calloutIntervalMs: 4500,
    calloutFadeMs:     220,
  });

  /**
   * Luis's canonical contact channels. The buttons always link to these values,
   * never to anything parsed out of the answer — the model's text only decides
   * *whether* a button appears, never where it points.
   * @readonly
   */
  const CONTACT = Object.freeze({
    email:        'lueduar15@gmail.com',
    whatsappDigits: '584247092980',
  });

  /** Tolerant of the spacing the model may introduce around the address. */
  const EMAIL_RE = /lueduar15\s*@\s*gmail\s*\.\s*com/i;

  /** The local part of the WhatsApp number, matched on digits only. */
  const PHONE_DIGITS = '4247092980';

  // ─── i18n ──────────────────────────────────────────────────────────────────

  /** @type {Record<'en'|'es', Record<string, string | Function | string[]>>} */
  const I18N = Object.freeze({
    en: {
      headerName:      "Luis's AI Assistant",
      headerStatus:    'Online',
      placeholder:     'Ask me anything about Luis…',
      welcomeMsg:      "Hi! I'm Luis's AI assistant. I can answer questions about his experience, projects, and skills. What would you like to know?",
      suggestionsLabel:'Suggested questions',
      suggestions: [
        'What impact did Luis have as Backend Developer at Complexity?',
        'How does Luis stop AI agents from hallucinating in Cronix?',
        "What's the hardest production problem Luis has solved?",
      ],
      fallback:        'Sorry, the agent is currently unavailable. You can reach me at lueduar15@gmail.com',
      errorNetwork:    "I couldn't reach the agent — it looks like the connection dropped. Check your network and send the question again.",
      rateLimitMsg:    (secs) => `Too many requests. Please wait ${secs}s.`,
      providerWaitMsg: (secs) => `Please wait ${secs}s before trying again.`,
      providerRetryLabel: 'Try again',
      errorInvalidMsg: 'Invalid message. Please keep it under 1000 characters.',
      privacyNotice:   "Questions are stored for up to 90 days to improve this assistant. Please don't share sensitive data.",
      sendAriaLabel:   'Send message',
      launcherAriaOpen:  'Open chat assistant',
      launcherAriaClose: 'Close chat assistant',
      avatarAlt:         'Luis Romero AI assistant',
      callouts: [
        'Hiring AI/Backend? Ask me anything',
        '3+ yrs shipping AI & Backend to prod',
        'Ask about Cronix (450+ real bookings)',
        'RAG, LangGraph & guardrails — let’s talk',
        'Ask about my CV & verified metrics',
      ],
      waLabel:         'WhatsApp',
      waAria:          'Message Luis on WhatsApp',
      mailLabel:       'Email',
      mailAria:        'Write to Luis by email',
      sourcesAria:     'Verified sources',
      sourceLabels: {
        'LuisRomero_CV_ATS_EN.md': 'Resume',
        'LuisRomero_CV_ATS_ES.md': 'Resume',
        'cronix-stats.json':       'Cronix Metrics',
        'profile-overview':        'Career Overview',
        'profile-availability':    'Availability',
        'profile-contact':         'Contact',
        'profile-chat':            'About this chat',
        'profile-stories':         'Cases and decisions',
      },
    },
    es: {
      headerName:      'Asistente IA de Luis',
      headerStatus:    'En línea',
      placeholder:     'Pregúntame algo sobre Luis…',
      welcomeMsg:      '¡Hola! Soy el asistente IA de Luis. Puedo responder preguntas sobre su experiencia, proyectos y habilidades. ¿Qué te gustaría saber?',
      suggestionsLabel:'Preguntas sugeridas',
      suggestions: [
        '¿Qué impacto tuvo Luis como Backend Developer en Complexity?',
        '¿Cómo evita Luis que sus agentes de IA alucinen en Cronix?',
        '¿Cuál es el problema más difícil en producción que ha resuelto?',
      ],
      fallback:        'Lo siento, el agente no está disponible. Puedes contactarme en lueduar15@gmail.com',
      errorNetwork:    'No pude conectar con el asistente — parece que se cayó la conexión. Revisa tu red y vuelve a enviar la pregunta.',
      rateLimitMsg:    (secs) => `Demasiadas solicitudes. Por favor espera ${secs}s.`,
      providerWaitMsg: (secs) => `Podrás reintentar en ${secs}s.`,
      providerRetryLabel: 'Reintentar',
      errorInvalidMsg: 'Mensaje inválido. Mantenlo bajo 1000 caracteres.',
      privacyNotice:   'Las preguntas se guardan hasta 90 días para mejorar este asistente. No compartas datos sensibles.',
      sendAriaLabel:   'Enviar mensaje',
      launcherAriaOpen:  'Abrir asistente de chat',
      launcherAriaClose: 'Cerrar asistente de chat',
      avatarAlt:         'Asistente IA de Luis Romero',
      callouts: [
        '¿Evaluando mi perfil? Pregúntame',
        '3+ años en IA y Backend en producción',
        'Pregúntame por Cronix (450+ citas reales)',
        '¿RAG, LangGraph o guardrails? Charlemos',
        'Consulta mi CV y métricas verificadas',
      ],
      waLabel:         'WhatsApp',
      waAria:          'Escribir a Luis por WhatsApp',
      mailLabel:       'Correo',
      mailAria:        'Escribir a Luis por correo',
      sourcesAria:     'Fuentes verificadas',
      sourceLabels: {
        'LuisRomero_CV_ATS_EN.md': 'Currículum',
        'LuisRomero_CV_ATS_ES.md': 'Currículum',
        'cronix-stats.json':       'Métricas de Cronix',
        'profile-overview':        'Perfil profesional',
        'profile-availability':    'Disponibilidad',
        'profile-contact':         'Contacto',
        'profile-chat':            'Sobre este chat',
        'profile-stories':         'Casos y decisiones',
      },
    },
  });

  // ─── Session token ─────────────────────────────────────────────────────────

  const UUID_V4_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function generateUUIDv4() {
    // Prefer the native generator — always RFC-4122 compliant
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    // Fallback: variant nibble must be 8, 9, a or b → mask with 0x3 then set bit 3
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const rand = crypto.getRandomValues(new Uint8Array(1))[0];
      const r = c === 'x' ? rand & 0x0f : (rand & 0x3) | 0x8;
      return r.toString(16);
    });
  }

  function getOrCreateSessionToken() {
    const key    = 'cw_session_token';
    const stored = sessionStorage.getItem(key);
    // Reuse only if the cached token is a valid v4 — heal sessions that
    // received a malformed token from the previous generator
    if (stored && UUID_V4_RE.test(stored)) return stored;
    const token = generateUUIDv4();
    sessionStorage.setItem(key, token);
    return token;
  }

  // ─── State (single source of truth, never accessed directly outside helpers)

  const state = {
    sessionToken:   getOrCreateSessionToken(),
    /** @type {Array<{id:string, role:string, content:string, timestamp:number, error:boolean, sources:string[]}>} */
    messages:       [],
    isOpen:         false,
    isLoading:      false,
    hasHadExchange: false,
    rateLimitUntil: /** @type {number|null} */ (null),
    rateLimitTimer: /** @type {ReturnType<typeof setTimeout>|null} */ (null),
    calloutIndex:   0,
    calloutTimer:   /** @type {ReturnType<typeof setInterval>|null} */ (null),
    calloutFadeTimer: /** @type {ReturnType<typeof setTimeout>|null} */ (null),
    calloutFreshTimer: /** @type {ReturnType<typeof setTimeout>|null} */ (null),
    providerRetry:  /** @type {HTMLButtonElement|null} */ (null),
    _justOpened:    false,  // prevent close-on-same-tick when panel opens
  };

  // ─── i18n helpers ──────────────────────────────────────────────────────────

  function getLang() {
    return document.documentElement.lang === 'es' ? 'es' : 'en';
  }

  function t(key, ...args) {
    const val = I18N[getLang()][key];
    return typeof val === 'function' ? val(...args) : val;
  }

  // ─── DOM factory helpers ───────────────────────────────────────────────────

  /**
   * Creates a DOM element with attributes, event listeners, and children.
   * Never uses innerHTML — safe from XSS.
   * @param {string} tag
   * @param {Record<string, any>} attrs
   * @param {...(Node|string|null|undefined)} children
   * @returns {HTMLElement}
   */
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className')        node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else                          node.setAttribute(k, v);
    }
    for (const child of children) {
      if (child == null) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  /**
   * Creates an inline SVG icon (stroke-based, currentColor).
   * @param {string} pathMarkup  SVG inner markup
   * @param {string} [viewBox]
   * @returns {SVGElement}
   */
  function svgIcon(pathMarkup, viewBox = '0 0 24 24') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox',           viewBox);
    svg.setAttribute('fill',              'none');
    svg.setAttribute('stroke',            'currentColor');
    svg.setAttribute('stroke-width',      '2');
    svg.setAttribute('stroke-linecap',    'round');
    svg.setAttribute('stroke-linejoin',   'round');
    svg.innerHTML = pathMarkup; // SVG path strings are safe — not user input
    return svg;
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString(getLang() === 'es' ? 'es-CO' : 'en-US', {
      hour: '2-digit', minute: '2-digit',
    });
  }

  // ─── DOM refs (populated by buildWidget, never reassigned after that) ───────

  /** @type {{ launcher: HTMLElement, callout: HTMLButtonElement, calloutText: HTMLElement, bubble: HTMLButtonElement, panel: HTMLElement, messages: HTMLElement, input: HTMLTextAreaElement, sendBtn: HTMLButtonElement, suggestions: HTMLElement, rateLimitBar: HTMLElement, typing: HTMLElement|null }} */
  const dom = {
    launcher:     null,
    callout:      null,
    calloutText:  null,
    bubble:       null,
    panel:        null,
    messages:     null,
    input:        null,
    sendBtn:      null,
    suggestions:  null,
    rateLimitBar: null,
    typing:       null,
  };

  // ─── Widget construction ───────────────────────────────────────────────────

  /**
   * Resolves an image path under `assets/images/` so it works from both `/`
   * and `/spanish/`, as well as subpath deployments.
   * @param {string} filename
   * @param {string} [override]
   * @returns {string}
   */
  function resolveImageSrc(filename, override) {
    if (override) return override;
    const scriptSrc =
      document.currentScript?.getAttribute('src') ||
      document.querySelector('script[src*="chat-widget.js"]')?.getAttribute('src');
    if (scriptSrc) {
      return scriptSrc.replace(/js\/chat-widget\.js(?:\?.*)?$/, `images/${filename}`);
    }
    const inSpanishDir =
      typeof window !== 'undefined' && /\/spanish(?:\/|$)/.test(window.location?.pathname ?? '');
    return inSpanishDir ? `../assets/images/${filename}` : `assets/images/${filename}`;
  }

  function buildBubble() {
    const avatarOverride = typeof window !== 'undefined' ? window.__CHAT_AVATAR__ : '';
    const avatarImg = el('img', {
      className: 'cw-bubble-avatar',
      src:       resolveImageSrc('chat-assistant.webp', avatarOverride),
      alt:       t('avatarAlt'),
      decoding:  'async',
    });
    const iconClose = svgIcon('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>');
    iconClose.classList.add('cw-bubble-icon', 'cw-bubble-icon--close');

    return el(
      'button',
      {
        className:       'cw-bubble',
        type:            'button',
        'aria-label':    t('launcherAriaOpen'),
        'aria-expanded': 'false',
        onclick:         togglePanel,
      },
      avatarImg,
      iconClose
    );
  }

  function buildCallout() {
    const callouts = t('callouts');
    dom.calloutText = el('span', {
      className:   'cw-callout-text',
      textContent: Array.isArray(callouts) && callouts.length ? callouts[0] : '',
    });

    return el(
      'button',
      {
        className:    'cw-callout',
        type:         'button',
        'aria-label': t('launcherAriaOpen'),
        onclick:      togglePanel,
      },
      el('span', { className: 'cw-callout-sheen', 'aria-hidden': 'true' }),
      el('span', { className: 'cw-callout-dot', 'aria-hidden': 'true' }),
      dom.calloutText
    );
  }

  function startCalloutRotation() {
    const callouts = t('callouts');
    if (!Array.isArray(callouts) || callouts.length <= 1) return;
    if (dom.calloutText) dom.calloutText.textContent = callouts[state.calloutIndex % callouts.length];

    if (state.calloutTimer) clearInterval(state.calloutTimer);
    state.calloutTimer = setInterval(() => {
      if (!dom.callout?.isConnected) {
        clearInterval(state.calloutTimer);
        state.calloutTimer = null;
        return;
      }
      if (state.isOpen || document.hidden) return;
      const list = t('callouts');
      if (!Array.isArray(list) || list.length <= 1) return;

      const nextIndex = (state.calloutIndex + 1) % list.length;
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (reducedMotion) {
        state.calloutIndex = nextIndex;
        dom.calloutText.textContent = list[nextIndex];
        return;
      }

      dom.callout.classList.remove('is-fresh');
      dom.callout.classList.add('is-switching');
      if (state.calloutFadeTimer) clearTimeout(state.calloutFadeTimer);
      state.calloutFadeTimer = setTimeout(() => {
        state.calloutIndex = nextIndex;
        if (dom.calloutText) dom.calloutText.textContent = list[nextIndex];
        dom.callout?.classList.remove('is-switching');
        dom.callout?.classList.add('is-fresh');
        if (state.calloutFreshTimer) clearTimeout(state.calloutFreshTimer);
        state.calloutFreshTimer = setTimeout(() => {
          dom.callout?.classList.remove('is-fresh');
        }, 750);
      }, CONFIG.calloutFadeMs);
    }, CONFIG.calloutIntervalMs);
  }

  function buildHeader() {
    const headerOverride = typeof window !== 'undefined' ? window.__CHAT_HEADER_AVATAR__ : '';
    const avatarImg = el('img', {
      className: 'cw-header-avatar-img',
      src:       resolveImageSrc('profile-without-bg.png', headerOverride),
      alt:       '',
      decoding:  'async',
    });
    const closeSvg  = svgIcon('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>');

    return el('div', { className: 'cw-header' },
      el('div', { className: 'cw-header-avatar', 'aria-hidden': 'true' }, avatarImg),
      el('div', { className: 'cw-header-info' },
        el('div', { className: 'cw-header-name',   textContent: t('headerName')   }),
        el('div', { className: 'cw-header-status', textContent: t('headerStatus') })
      ),
      el('button', { className: 'cw-close-btn', 'aria-label': 'Close chat', onclick: togglePanel }, closeSvg)
    );
  }

  function buildInputArea() {
    const sendSvg = svgIcon('<line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>');

    dom.input = el('textarea', {
      className:   'cw-input',
      placeholder: t('placeholder'),
      rows:        '1',
      'aria-label': t('placeholder'),
      onkeydown:   handleInputKeydown,
      oninput:     autoResizeInput,
    });

    dom.sendBtn = el('button', {
      className:   'cw-send-btn',
      'aria-label': t('sendAriaLabel'),
      onclick:     () => handleSend(),
    }, sendSvg);

    return el('div', { className: 'cw-input-area' }, dom.input, dom.sendBtn);
  }

  function buildWidget() {
    dom.callout      = buildCallout();
    dom.bubble       = buildBubble();
    dom.launcher     = el('div', { className: 'cw-launcher' }, dom.callout, dom.bubble);
    dom.messages     = el('div', { className: 'cw-messages', role: 'log', 'aria-live': 'polite', 'aria-label': 'Chat messages' });
    dom.suggestions  = el('div', { className: 'cw-suggestions' });
    dom.rateLimitBar = el('div', { className: 'cw-rate-limit-bar' });

    const inputArea = buildInputArea();

    dom.panel = el('div',
      { className: 'cw-panel', role: 'dialog', 'aria-label': 'Chat assistant', 'aria-modal': 'false' },
      buildHeader(),
      dom.messages,
      dom.suggestions,
      dom.rateLimitBar,
      inputArea,
      el('p', { className: 'cw-privacy', textContent: t('privacyNotice') })
    );

    document.body.appendChild(dom.launcher);
    document.body.appendChild(dom.panel);
    attachGlobalListeners();
    startCalloutRotation();
  }

  function attachGlobalListeners() {
    // Close on outside click — Requirement 1.3
    // Use capture=false so the bubble's own click handler runs first and sets
    // a short-lived flag, preventing the document listener from immediately
    // closing the panel on the very same click that opened it.
    document.addEventListener('click', (e) => {
      // Use composedPath() (snapshotted at dispatch) instead of contains():
      // a handler such as a suggestion click may detach its target from the
      // DOM before this listener runs, which would make contains() report the
      // click as "outside" and wrongly close the panel.
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const insideWidget = path.includes(dom.panel) || path.includes(dom.launcher);
      if (state.isOpen && !state._justOpened && !insideWidget) {
        closePanel();
      }
      state._justOpened = false;
    });
    // Close on Escape — Requirement 1.3
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.isOpen) closePanel();
    });
  }

  // ─── Panel state ───────────────────────────────────────────────────────────

  function openPanel() {
    state.isOpen     = true;
    state._justOpened = true; // prevent document click listener from closing on same tick
    dom.panel.classList.add('is-open');
    dom.launcher.classList.add('is-open');
    dom.bubble.classList.add('is-open');
    dom.bubble.setAttribute('aria-expanded', 'true');
    dom.bubble.setAttribute('aria-label', t('launcherAriaClose'));

    if (state.messages.length === 0) {
      addMessage('assistant', t('welcomeMsg'));
      renderSuggestions();
    }

    scrollToBottom();
    setTimeout(() => dom.input.focus(), 220);
  }

  function closePanel() {
    state.isOpen = false;
    dom.panel.classList.remove('is-open');
    dom.launcher.classList.remove('is-open');
    dom.bubble.classList.remove('is-open');
    dom.bubble.setAttribute('aria-expanded', 'false');
    dom.bubble.setAttribute('aria-label', t('launcherAriaOpen'));
  }

  function togglePanel() {
    state.isOpen ? closePanel() : openPanel();
  }

  // ─── Messages ──────────────────────────────────────────────────────────────

  function addMessage(role, content, opts = {}) {
    const msg = {
      id:        generateUUIDv4(),
      role,
      content,
      timestamp: Date.now(),
      error:     opts.error   ?? false,
      sources:   opts.sources ?? [],
    };

    state.messages.push(msg);
    if (state.messages.length > CONFIG.maxMessages) state.messages.shift();

    renderMessage(msg);
    scrollToBottom();
    return msg;
  }

  // ─── Contact shortcuts ─────────────────────────────────────────────────────
  // When an answer hands out a contact channel, the visitor should not have to
  // copy an address or a phone number by hand on a phone. The answer text is
  // left exactly as it is — the buttons are added underneath it, so a detection
  // miss costs nothing and the data stays selectable.

  /** Digits only, so any spacing or dashes the model chose still match. */
  function mentionsWhatsApp(text) {
    return text.replace(/\D/g, '').includes(PHONE_DIGITS);
  }

  function mentionsEmail(text) {
    return EMAIL_RE.test(text);
  }

  function contactLink(href, iconMarkup, label, ariaLabel, extraAttrs = {}) {
    return el(
      'a',
      {
        className:    'cw-contact-btn',
        href,
        'aria-label': ariaLabel,
        ...extraAttrs,
      },
      svgIcon(iconMarkup),
      el('span', { textContent: label })
    );
  }

  /**
   * Row of contact buttons for an answer, or null when it hands out no channel.
   * @param {string} text
   * @returns {HTMLElement|null}
   */
  function buildContactActions(text) {
    const wantsWhatsApp = mentionsWhatsApp(text);
    const wantsEmail    = mentionsEmail(text);
    if (!wantsWhatsApp && !wantsEmail) return null;

    const row = el('div', { className: 'cw-contact-actions' });

    if (wantsWhatsApp) {
      row.appendChild(contactLink(
        `https://wa.me/${CONTACT.whatsappDigits}`,
        '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>',
        t('waLabel'),
        t('waAria'),
        { target: '_blank', rel: 'noopener noreferrer' }
      ));
    }

    if (wantsEmail) {
      // mailto: on purpose — it hands off to whatever mail client the visitor
      // already uses instead of assuming Gmail in a browser.
      row.appendChild(contactLink(
        `mailto:${CONTACT.email}`,
        '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path><polyline points="22,6 12,13 2,6"></polyline>',
        t('mailLabel'),
        t('mailAria')
      ));
    }

    return row;
  }

  function formatSourceLabel(source) {
    const labels = t('sourceLabels');
    return (labels && labels[source]) || source;
  }

  /**
   * Renders discrete source chips under an assistant answer when the backend
   * cited verified chunks. Raw filenames are mapped to clean labels in I18N.
   * @param {string[]} sources
   * @returns {HTMLElement|null}
   */
  function buildSourcesList(sources) {
    if (!Array.isArray(sources) || sources.length === 0) return null;

    const seen = new Set();
    const list = el('div', { className: 'cw-msg-sources', 'aria-label': t('sourcesAria') });

    for (const raw of sources) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const label = formatSourceLabel(raw);
      if (seen.has(label)) continue;
      seen.add(label);
      list.appendChild(el('span', {
        className:     'cw-source-chip',
        'data-source': raw,
        textContent:   label,
      }));
    }

    return list.childNodes.length > 0 ? list : null;
  }

  function renderMessage(msg) {
    dom.typing?.remove();
    dom.typing = null;

    const roleClass =
      msg.role === 'user' ? 'cw-msg--user'
      : msg.error         ? 'cw-msg--error'
      :                     'cw-msg--assistant';

    // Only a real answer offers shortcuts or verified source chips: never the
    // visitor's own message, and never an error (whose fallback copy carries email).
    const isRealAnswer = msg.role === 'assistant' && !msg.error;
    const actions      = isRealAnswer ? buildContactActions(msg.content) : null;
    const sourcesList  = isRealAnswer ? buildSourcesList(msg.sources)    : null;

    const wrapper = el('div', { className: `cw-msg ${roleClass}` },
      el('div', { className: 'cw-msg-bubble', textContent: msg.content }),
      actions,
      sourcesList,
      el('span', { className: 'cw-msg-time',   textContent: formatTime(msg.timestamp) })
    );

    dom.messages.appendChild(wrapper);
  }

  function showTyping() {
    dom.typing = el('div', { className: 'cw-msg cw-msg--assistant' },
      el('div', { className: 'cw-typing' }, el('span'), el('span'), el('span'))
    );
    dom.messages.appendChild(dom.typing);
    scrollToBottom();
  }

  function scrollToBottom() {
    requestAnimationFrame(() => { dom.messages.scrollTop = dom.messages.scrollHeight; });
  }

  // ─── Suggestions — Requirements 7.1–7.5 ───────────────────────────────────

  function renderSuggestions() {
    dom.suggestions.innerHTML = '';
    if (state.hasHadExchange) return;

    dom.suggestions.appendChild(
      el('div', { className: 'cw-suggestion-label', textContent: t('suggestionsLabel') })
    );

    for (const question of t('suggestions')) {
      dom.suggestions.appendChild(
        el('button', {
          className:   'cw-suggestion-btn',
          textContent: question,
          onclick:     () => { dom.input.value = question; handleSend(); },
        })
      );
    }
  }

  function hideSuggestions() {
    dom.suggestions.innerHTML = '';
  }

  // ─── Input ─────────────────────────────────────────────────────────────────

  function handleInputKeydown(e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  }

  function autoResizeInput() {
    dom.input.style.height = 'auto';
    dom.input.style.height = `${Math.min(dom.input.scrollHeight, 120)}px`;
  }

  function setInputDisabled(disabled) {
    dom.input.disabled  = disabled;
    dom.sendBtn.disabled = disabled;
  }

  // ─── Rate limit UI — Requirement 5.2 ──────────────────────────────────────

  function startRateLimitCountdown(retryAfterSecs, retryButton = null) {
    if (state.rateLimitTimer) clearTimeout(state.rateLimitTimer);

    state.rateLimitUntil = Date.now() + Math.ceil(retryAfterSecs) * 1000;
    setInputDisabled(true);
    dom.rateLimitBar.classList.add('is-visible');

    function tick() {
      const remaining = Math.max(0, Math.ceil((state.rateLimitUntil - Date.now()) / 1000));
      dom.rateLimitBar.textContent = t(retryButton ? 'providerWaitMsg' : 'rateLimitMsg', remaining);

      if (remaining <= 0) {
        dom.rateLimitBar.classList.remove('is-visible');
        state.rateLimitUntil = null;
        state.rateLimitTimer = null;
        setInputDisabled(false);
        if (retryButton) retryButton.disabled = false;
        dom.input.focus();
      } else {
        state.rateLimitTimer = setTimeout(tick, 1000);
      }
    }
    tick();
  }

  function clearProviderRetry() {
    state.providerRetry?.remove();
    state.providerRetry = null;
  }

  function offerProviderRetry(text, seconds, history) {
    const button = el('button', {
      type: 'button',
      className: 'cw-provider-retry cw-contact-btn',
      textContent: t('providerRetryLabel'),
      onclick: () => {
        if (state.providerRetry !== button || button.disabled || state.isLoading ||
          (state.rateLimitUntil && Date.now() < state.rateLimitUntil)) return;
        clearProviderRetry();
        void sendMessage(text, 0, true, history);
      },
    });
    button.disabled = true;
    state.providerRetry = button;
    dom.messages.lastElementChild?.appendChild(button);
    scrollToBottom();
    startRateLimitCountdown(seconds, button);
  }

  // ─── Failure reports ───────────────────────────────────────────────────────
  // Timeouts, dropped connections and unreadable responses are invisible to the
  // server, so the widget tells it the kind of failure and the question that
  // failed. Best effort: nothing waits for it and the visitor sees nothing.

  /** Reports that could not leave, waiting for the connection. */
  const pendingReports = [];

  function requestHeaders() {
    const headers = { 'Content-Type': 'application/json', 'X-Session-Token': state.sessionToken };
    if (ANON_KEY) {
      headers['Authorization'] = `Bearer ${ANON_KEY}`;
    }
    return headers;
  }

  function holdReport(report) {
    if (pendingReports.length < CONFIG.maxPendingReports) pendingReports.push(report);
    window.addEventListener('online', flushReports, { once: true });
  }

  /**
   * @param {{report: string, message: string}} report
   * @param {boolean} [deferred] A deferred report is not held again.
   */
  async function sendReport(report, deferred = false) {
    try {
      await fetch(ENDPOINT, {
        method:    'POST',
        headers:   requestHeaders(),
        body:      JSON.stringify(report),
        keepalive: true,
      });
    } catch {
      if (!deferred) holdReport(report);
    }
  }

  function flushReports() {
    for (const report of pendingReports.splice(0)) void sendReport(report, true);
  }

  function reportFailure(kind, message) {
    const report = { report: kind, message };
    if (navigator.onLine === false) holdReport(report);
    else void sendReport(report);
  }

  // ─── Send & retry — Requirements 5.1, 5.3, 5.4 ───────────────────────────

  async function handleSend() {
    const text = dom.input.value.trim();
    if (!text || state.isLoading) return;
    if (state.rateLimitUntil && Date.now() < state.rateLimitUntil) return;

    // Client-side validation to avoid round-trip for obvious errors
    if (text.length > 1000) {
      addMessage('assistant', t('errorInvalidMsg'), { error: true });
      return;
    }

    clearProviderRetry();
    dom.input.value        = '';
    dom.input.style.height = 'auto';

    if (!state.hasHadExchange) hideSuggestions();

    const history = completedTurns(); // before this message joins the list
    addMessage('user', text);
    await sendMessage(text, 0, false, history);
  }

  /** The last answered questions, so the server can understand a follow-up. */
  function completedTurns() {
    const turns = [];
    for (const { role, content, error } of state.messages) {
      if (role === 'user') turns.push({ question: content });
      // The last answer wins: a provider retry adds the real one after the busy message.
      else if (turns.length && !error && typeof content === 'string') {
        turns.at(-1).answer = content.slice(0, CONFIG.historyChars);
      }
    }
    return turns.filter((turn) => turn.answer).slice(-CONFIG.historyTurns);
  }

  /**
   * Sends a message with exponential retry on 5xx / dropped connection.
   * @param {string} text
   * @param {number} attempt  0-indexed
   * @param {boolean} providerRetry  An explicit one-shot retry after a provider limit.
   * @param {Array<{question: string, answer: string}>} history  Turns before this message.
   */
  async function sendMessage(text, attempt, providerRetry, history) {
    state.isLoading = true;
    setInputDisabled(true);
    if (attempt === 0) showTyping();

    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
    let responded    = false; // a 2xx arrived, so a later error means it was unreadable

    try {
      const lang     = getLang(); // read at exact send moment — Requirement 6.3
      const headers  = requestHeaders();
      const response = await fetch(ENDPOINT, {
        method:  'POST',
        headers,
        body:    JSON.stringify({ message: text, lang, ...(history.length ? { history } : {}) }),
        signal:  controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.status === 429) {
        dom.typing?.remove(); dom.typing = null;
        const data = await response.json().catch(() => ({}));
        startRateLimitCountdown(data.retry_after ?? 60);
        state.isLoading = false;
        return;
      }

      if (response.status === 400 || response.status === 422) {
        dom.typing?.remove(); dom.typing = null;
        const data = await response.json().catch(() => ({}));
        console.error('[chat-widget] Validation error:', data);
        // 400 is a rejected session token, never the visitor's text
        addMessage('assistant', t(response.status === 422 ? 'errorInvalidMsg' : 'fallback'), { error: true });
        state.isLoading = false;
        setInputDisabled(false);
        return;
      }

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      responded  = true;
      const data = await response.json();
      dom.typing?.remove(); dom.typing = null;

      addMessage('assistant', data.answer, { sources: data.sources ?? [] });
      state.hasHadExchange = true;
      state.isLoading      = false;
      flushReports(); // the connection works again
      const wait = data.providerRetryAfterSeconds;
      if (!providerRetry && Number.isInteger(wait) && wait >= 1 && wait <= 8) {
        offerProviderRetry(text, wait, history);
      } else {
        setInputDisabled(false);
        dom.input.focus();
      }

    } catch (err) {
      clearTimeout(timeoutId);
      // Only a 5xx proves the agent itself answered badly. A rejected fetch or an
      // abort means the request never completed a round trip — the visitor's
      // connection, a VPN hiccup, an extension. Both used to print "the agent is
      // currently unavailable", which reads as "this site is broken" for what is
      // usually a dropped connection, and hides the one thing the visitor could
      // act on. Production logs for a conversation that showed that message four
      // times: three of the requests never reached Supabase at all (no preflight,
      // no POST), and the fourth was served in 1181 ms and logged — its response
      // simply never made it back to the browser.
      const isHttpError = /^HTTP \d{3}$/.test(err.message ?? '');
      const isTimeout   = err.name === 'AbortError';
      console.error('[chat-widget] Request error:', isTimeout ? 'timeout' : err.message);

      // A timeout is not retried: the visitor already waited the full limit, and the
      // server may still be answering, so a resend would spend the LLM quota twice.
      if (!isTimeout && !providerRetry && attempt < CONFIG.retryDelaysMs.length) {
        await new Promise((r) => setTimeout(r, CONFIG.retryDelaysMs[attempt]));
        return sendMessage(text, attempt + 1, false, history);
      }

      dom.typing?.remove(); dom.typing = null;
      addMessage('assistant', isHttpError ? t('fallback') : t('errorNetwork'), { error: true });
      state.isLoading = false;
      setInputDisabled(false);
      reportFailure(isTimeout ? 'timeout' : isHttpError ? 'http_error' : responded ? 'bad_response' : 'network', text);
    }
  }

  // ─── Init ──────────────────────────────────────────────────────────────────

  function init() {
    if (document.querySelector('.cw-bubble')) return; // prevent double init
    buildWidget();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
