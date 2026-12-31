/**
 * Chat Widget tests — Vitest + jsdom + fast-check
 * Feature: portfolio-conversational-agent
 * Requirements: 1.x, 5.x, 6.x, 7.x, 9.x
 *
 * Strategy: the widget is an IIFE that mutates the DOM on execution.
 * We load it by reading the source and running it with vm.runInThisContext() in
 * the jsdom context, resetting the DOM between tests. The `filename` must be the
 * widget's file:// URL: v8 coverage drops any script whose URL is not file://,
 * so code evaluated through Function() is reported as 0% covered.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { runInThisContext } from 'vm';

// ─── Widget source (read once) ────────────────────────────────────────────────

const WIDGET_SRC = readFileSync(
  resolve(process.cwd(), 'assets/js/chat-widget.js'),
  'utf-8'
);
const WIDGET_URL = pathToFileURL(resolve(process.cwd(), 'assets/js/chat-widget.js')).href;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function loadWidget(lang = 'en', endpoint = 'https://mock.supabase.co/functions/v1/chat', { storedToken } = {}) {
  // Reset DOM completely
  document.body.innerHTML = '';
  document.documentElement.lang = lang;
  sessionStorage.clear();
  // Seeded before execution: the widget reads the token once, on load
  if (storedToken !== undefined) sessionStorage.setItem('cw_session_token', storedToken);

  // Set endpoint on window
  window.__CHAT_ENDPOINT__ = endpoint;

  // Execute widget IIFE in current window context
  runInThisContext(WIDGET_SRC, { filename: WIDGET_URL });
}

const getBubble     = () => document.querySelector('.cw-bubble');
const getPanel      = () => document.querySelector('.cw-panel');
const getInput      = () => document.querySelector('.cw-input');
const getSendBtn    = () => document.querySelector('.cw-send-btn');
const getSuggBtns   = () => document.querySelectorAll('.cw-suggestion-btn');
const getMessages   = () => document.querySelectorAll('.cw-msg');
const getRateLimitBar = () => document.querySelector('.cw-rate-limit-bar');

const isPanelOpen = () => getPanel()?.classList.contains('is-open') ?? false;
const isSuggestionsVisible = () => getSuggBtns().length > 0;

function clickBubble() { getBubble()?.click(); }

// A failed question also sends a failure report; these tests count only questions.
const isReport = (init) => 'report' in JSON.parse(init.body);
const questionCalls = (mock) => mock.mock.calls.filter(([, init]) => !isReport(init));

// ─── Example tests: DOM rendering — Requirement 1.1 ──────────────────────────

describe('Chat Widget — DOM rendering', () => {
  beforeEach(() => loadWidget('en'));
  afterEach(() => vi.restoreAllMocks());

  it('renders the bubble button in the DOM', () => {
    expect(getBubble()).toBeTruthy();
  });

  it('panel is closed by default', () => {
    expect(isPanelOpen()).toBe(false);
  });

  it('panel opens when bubble is clicked — Req 1.2', () => {
    clickBubble();
    expect(isPanelOpen()).toBe(true);
  });

  it('panel closes when bubble is clicked again — Req 1.3', () => {
    clickBubble();
    clickBubble();
    expect(isPanelOpen()).toBe(false);
  });

  it('panel closes on Escape key — Req 1.3', () => {
    clickBubble();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isPanelOpen()).toBe(false);
  });

  it('panel closes on click outside — Req 1.3', () => {
    clickBubble();
    // Click on body (outside panel and bubble)
    const outsideEl = document.createElement('div');
    document.body.appendChild(outsideEl);
    outsideEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(isPanelOpen()).toBe(false);
  });

  it('shows welcome message on first open', () => {
    clickBubble();
    const msgs = getMessages();
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    expect(msgs[0].classList.contains('cw-msg--assistant')).toBe(true);
  });

  it('history persists after closing and reopening — Req 1.4', () => {
    clickBubble(); // open → welcome message added
    const countAfterOpen = getMessages().length;
    clickBubble(); // close
    clickBubble(); // reopen
    // Messages should still be there (no re-init because bubble already exists)
    expect(getMessages().length).toBe(countAfterOpen);
  });
});

// ─── Example tests: Localisation — Requirement 1.6 ───────────────────────────

describe('Chat Widget — Localisation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('placeholder contains English hint when lang=en', () => {
    loadWidget('en');
    expect(getInput()?.placeholder).toBeTruthy();
    // Should be non-empty
    expect(getInput()?.placeholder.length).toBeGreaterThan(0);
  });

  it('shows 3 EN suggested questions', () => {
    loadWidget('en');
    clickBubble();
    const texts = Array.from(getSuggBtns()).map(b => b.textContent ?? '');
    expect(texts).toHaveLength(3);
    expect(texts.some(t => t.includes('Complexity'))).toBe(true);
    expect(texts.some(t => t.includes('Cronix'))).toBe(true);
    expect(texts.some(t => t.includes('production problem'))).toBe(true);
  });

  it('shows 3 ES suggested questions', () => {
    loadWidget('es');
    clickBubble();
    const texts = Array.from(getSuggBtns()).map(b => b.textContent ?? '');
    expect(texts).toHaveLength(3);
    expect(texts.some(t => t.includes('Complexity'))).toBe(true);
    expect(texts.some(t => t.includes('Cronix'))).toBe(true);
    expect(texts.some(t => t.includes('problema más difícil'))).toBe(true);
  });
});

// ─── Example tests: Suggested questions — Requirements 7.1–7.4 ───────────────

describe('Chat Widget — Suggested questions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows exactly 3 suggested questions on first open', () => {
    loadWidget('en');
    clickBubble();
    expect(getSuggBtns().length).toBe(3);
  });

  it('clicking a suggestion fills and sends it — Req 7.4', async () => {
    loadWidget('en');
    let sentBody = null;
    vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true, status: 200,
      json: () => Promise.resolve({ answer: 'Mock answer', sources: [] }),
    });

    clickBubble();
    const firstSugg = getSuggBtns()[0];
    const suggText = firstSugg.textContent;
    firstSugg.click();

    await new Promise(r => setTimeout(r, 50));
    // A user message should have appeared
    const userMsgs = Array.from(getMessages()).filter(m => m.classList.contains('cw-msg--user'));
    expect(userMsgs.length).toBeGreaterThan(0);
    expect(userMsgs[0].querySelector('.cw-msg-bubble')?.textContent).toBe(suggText);
  });
});

// ─── Example tests: Rate limit UI — Requirement 5.2 ─────────────────────────

describe('Chat Widget — Rate limit UI (HTTP 429)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('disables input and shows countdown bar on 429', async () => {
    loadWidget('en');
    vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: false, status: 429,
      json: () => Promise.resolve({ error: 'rate_limit_exceeded', retry_after: 30 }),
    });

    clickBubble();
    getInput().value = 'test question';
    getSendBtn()?.click();

    await new Promise(r => setTimeout(r, 100));

    expect(getInput()?.disabled).toBe(true);
    expect(getRateLimitBar()?.classList.contains('is-visible')).toBe(true);
  });
});

describe('Chat Widget — voluntary provider retry', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(['success', 'busy', 'error'])('retries once by choice, even if the result is %s', async (result) => {
    vi.useFakeTimers();
    loadWidget('es');
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({ answer: 'El asistente está ocupado. Contacto: lueduar15@gmail.com',
          sources: [], providerRetryAfterSeconds: 5 }),
      })
      .mockResolvedValue(result === 'error' ? { ok: false, status: 503 } : {
        ok: true, status: 200,
        json: async () => result === 'busy'
          ? { answer: 'El asistente sigue ocupado.', sources: [], providerRetryAfterSeconds: 3 }
          : { answer: 'Respuesta recuperada.', sources: ['profile-overview'] },
      });
    clickBubble();
    getInput().value = 'Mi pregunta original';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(0);

    const retry = document.querySelector('.cw-provider-retry');
    expect(retry?.textContent).toBe('Reintentar');
    expect(retry.disabled).toBe(true);
    expect(document.querySelector('a[href^="mailto:"]')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(4999);
    retry.click();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(retry.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    retry.click();
    retry.click();
    await vi.advanceTimersByTimeAsync(10000);

    expect(questionCalls(fetchMock)).toHaveLength(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ message: 'Mi pregunta original', lang: 'es' });
    expect(document.querySelectorAll('.cw-msg--user')).toHaveLength(1);
    expect(document.querySelector('.cw-provider-retry')).toBeNull();
    if (result === 'success') {
      expect(document.querySelector('[data-source="profile-overview"]')).not.toBeNull();
    }
  });
});

// ─── Property 10: Suggested questions hidden after first exchange ─────────────
// Feature: portfolio-conversational-agent
// Property 10: Preguntas sugeridas invisibles tras primer intercambio

describe('Property 10 — Suggestions hidden after first exchange', () => {
  afterEach(() => vi.restoreAllMocks());

  it('PBT: suggestions hidden for any N completed exchanges (N ≥ 1)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        async (exchanges) => {
          loadWidget('en');

          vi.spyOn(global, 'fetch').mockResolvedValue({
            ok: true, status: 200,
            json: () => Promise.resolve({ answer: 'Mock answer', sources: [] }),
          });

          clickBubble();

          for (let i = 0; i < exchanges; i++) {
            const input = getInput();
            if (input && !input.disabled) {
              input.value = `Question ${i + 1}`;
              getSendBtn()?.click();
              await new Promise(r => setTimeout(r, 50));
            }
          }

          // After ≥1 exchange, suggestions must be hidden — Requirement 7.5
          expect(isSuggestionsVisible()).toBe(false);
        }
      ),
      { numRuns: 10, verbose: true }
    );
  });
});

// ─── Property 11: Retry exhausted before showing fallback ────────────────────
// Feature: portfolio-conversational-agent
// Property 11: Retry exhausto antes de mostrar fallback definitivo

describe('Property 11 — Retry exhausted before fallback', () => {
  afterEach(() => vi.restoreAllMocks());

  it('PBT: exactly 3 fetch calls before fallback on 5xx/timeout', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(), // true = 500 response, false = network error
        async (use500) => {
          // Use fake timers so retry delays (1s, 2s) are instant
          vi.useFakeTimers();

          loadWidget('en');

          let callCount = 0;
          vi.spyOn(global, 'fetch').mockImplementation((_url, init) => {
            if (!isReport(init)) callCount++;
            if (use500) {
              return Promise.resolve({
                ok: false, status: 500,
                json: () => Promise.resolve({ error: 'internal_error' }),
              });
            }
            return Promise.reject(new Error('Network error'));
          });

          clickBubble();
          getInput().value = 'Test question';
          getSendBtn()?.click();

          // Advance fake timers past all retry delays (1000ms + 2000ms) in steps
          // to let microtasks (promises) resolve between ticks
          await vi.advanceTimersByTimeAsync(1100);
          await vi.advanceTimersByTimeAsync(2100);
          await vi.advanceTimersByTimeAsync(500);

          vi.useRealTimers();

          // Must make exactly 3 attempts — Requirement 5.4
          expect(callCount).toBe(3);

          // Must show error/fallback message — Requirement 5.1
          const msgs = Array.from(getMessages());
          const hasError = msgs.some(m =>
            m.classList.contains('cw-msg--error') ||
            (m.classList.contains('cw-msg--assistant') &&
              (m.textContent?.includes('unavailable') || m.textContent?.includes('lueduar15')))
          );
          expect(hasError).toBe(true);
        }
      ),
      { numRuns: 4, verbose: true }
    );
  }, 30000);
});

// ─── Error copy names the side that actually broke ───────────────────────────
// A dropped request and a 5xx used to print the same "el agente no está
// disponible". In a real conversation that message appeared four times while
// the Edge Function logs showed three of those requests never arriving at all
// (no preflight, no POST) and the fourth being served in 1181 ms — the agent was
// healthy every time, and the visitor was told the opposite.

describe('Error copy — a dropped connection is not the agent being down', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Sends one question, exhausts both retries, returns the last message's text. */
  async function lastMessageAfterFailure(fetchImpl) {
    vi.useFakeTimers();
    loadWidget('es');
    vi.spyOn(global, 'fetch').mockImplementation(fetchImpl);

    clickBubble();
    getInput().value = '¿Dónde vive Luis?';
    getSendBtn()?.click();

    await vi.advanceTimersByTimeAsync(1100);
    await vi.advanceTimersByTimeAsync(2100);
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();

    const msgs = Array.from(getMessages());
    return msgs[msgs.length - 1]?.textContent ?? '';
  }

  it('a rejected fetch points at the connection', async () => {
    const text = await lastMessageAfterFailure(() =>
      Promise.reject(new TypeError('Failed to fetch'))
    );
    expect(text).toContain('conexión');
    expect(text).not.toContain('no está disponible');
  });

  it('an aborted request points at the connection too', async () => {
    const abort = () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    };
    const text = await lastMessageAfterFailure(abort);
    expect(text).toContain('conexión');
  });

  it('an HTTP 500 does report the agent as unavailable, with the email', async () => {
    const text = await lastMessageAfterFailure(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
    );
    expect(text).toContain('no está disponible');
    expect(text).toContain('lueduar15@gmail.com');
  });
});

// ─── Property 13: Widget transmits lang at exact send moment ──────────────────
// Feature: portfolio-conversational-agent
// Property 13: El widget transmite el lang del documento en el momento exacto del envío

describe('Property 13 — Lang transmitted at exact send moment', () => {
  afterEach(() => vi.restoreAllMocks());

  it('PBT: body.lang equals document.documentElement.lang at send time', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant('en'), fc.constant('es')),
        async (lang) => {
          loadWidget(lang);

          let capturedLang = null;
          vi.spyOn(global, 'fetch').mockImplementation((_url, opts) => {
            const body = JSON.parse(opts?.body ?? '{}');
            capturedLang = body.lang;
            return Promise.resolve({
              ok: true, status: 200,
              json: () => Promise.resolve({ answer: 'ok', sources: [] }),
            });
          });

          clickBubble();
          getInput().value = 'What is Luis experience?';
          getSendBtn()?.click();

          await new Promise(r => setTimeout(r, 80));

          // lang in request body must match document.documentElement.lang at send time
          expect(capturedLang).toBe(lang);
        }
      ),
      { numRuns: 100, verbose: true }
    );
  }, 30000);

  it('PBT: lang in body reflects DOM value at send time, even if changed mid-session', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant('en'), fc.constant('es')),
        fc.oneof(fc.constant('en'), fc.constant('es')),
        async (initialLang, langAtSendTime) => {
          loadWidget(initialLang);

          let capturedLang = null;
          vi.spyOn(global, 'fetch').mockImplementation((_url, opts) => {
            const body = JSON.parse(opts?.body ?? '{}');
            capturedLang = body.lang;
            return Promise.resolve({
              ok: true, status: 200,
              json: () => Promise.resolve({ answer: 'ok', sources: [] }),
            });
          });

          clickBubble();

          // Change lang AFTER opening widget but BEFORE sending
          document.documentElement.lang = langAtSendTime;

          getInput().value = 'Test message';
          getSendBtn()?.click();

          await new Promise(r => setTimeout(r, 80));

          if (capturedLang !== null) {
            // Must match the lang AT send time, not initial lang — Requirement 6.3
            expect(capturedLang).toBe(langAtSendTime === 'es' ? 'es' : 'en');
          }
        }
      ),
      { numRuns: 100, verbose: true }
    );
  }, 30000);
});

// ─── Contact shortcuts ────────────────────────────────────────────────────────
// When an answer hands out a contact channel, a WhatsApp / email button appears
// under it. The answer text itself is never rewritten: the buttons are an
// addition, so a detection miss degrades to exactly today's behaviour.

const getContactBtns = () =>
  document.querySelectorAll('.cw-msg--assistant .cw-contact-btn');

/** Drives a full send and resolves once the mocked answer has been rendered. */
async function sendAndRender(answer, { lang = 'en', ok = true, sources = [], waitMs = 80 } = {}) {
  loadWidget(lang);
  vi.spyOn(global, 'fetch').mockResolvedValue({
    ok, status: ok ? 200 : 500,
    json: () => Promise.resolve({ answer, sources }),
  });

  clickBubble();
  getInput().value = 'How do I reach Luis?';
  getSendBtn()?.click();
  await new Promise(r => setTimeout(r, waitMs));
}

describe('Chat Widget — contact shortcuts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders a mailto button when the answer gives the email', async () => {
    await sendAndRender('You can write to him at lueduar15@gmail.com.');

    const btns = getContactBtns();
    expect(btns.length).toBe(1);
    expect(btns[0].getAttribute('href')).toBe('mailto:lueduar15@gmail.com');
  });

  it('renders a wa.me button when the answer gives the phone number', async () => {
    await sendAndRender('Escríbele por WhatsApp al +58 424 709 2980.', { lang: 'es' });

    const btns = getContactBtns();
    expect(btns.length).toBe(1);
    expect(btns[0].getAttribute('href')).toBe('https://wa.me/584247092980');
    expect(btns[0].getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('renders both, in order, when the answer gives both', async () => {
    await sendAndRender(
      'Puedes escribirle a lueduar15@gmail.com o por WhatsApp al +58 424-709-2980.',
      { lang: 'es' }
    );

    const btns = getContactBtns();
    expect(btns.length).toBe(2);
    expect(btns[0].getAttribute('href')).toBe('https://wa.me/584247092980');
    expect(btns[1].getAttribute('href')).toBe('mailto:lueduar15@gmail.com');
  });

  it('leaves the answer text exactly as received', async () => {
    const answer = 'Escríbele a lueduar15@gmail.com o al +58 424 709 2980.';
    await sendAndRender(answer, { lang: 'es' });

    const bubbles = document.querySelectorAll('.cw-msg--assistant .cw-msg-bubble');
    expect(bubbles[bubbles.length - 1].textContent).toBe(answer);
  });

  it('adds nothing to an answer that hands out no channel', async () => {
    await sendAndRender('Luis works as a Backend Developer at Complexity.');
    expect(getContactBtns().length).toBe(0);
    expect(document.querySelector('.cw-contact-actions')).toBeNull();
  });

  it('never decorates an error message, whose fallback copy carries the email', async () => {
    // The widget's own error copy contains lueduar15@gmail.com. A naive
    // text match would turn every outage into a contact card.
    // The fallback only lands after both retries (1s + 2s), hence the wait.
    await sendAndRender('irrelevant', { ok: false, waitMs: 3600 });

    const errMsgs = document.querySelectorAll('.cw-msg--error');
    expect(errMsgs.length).toBeGreaterThan(0);
    expect(errMsgs[0].textContent).toContain('lueduar15@gmail.com');
    expect(document.querySelector('.cw-contact-actions')).toBeNull();
  });

  it('labels the buttons in the language of the page', async () => {
    await sendAndRender('Write to lueduar15@gmail.com', { lang: 'es' });
    expect(getContactBtns()[0].textContent).toContain('Correo');

    await sendAndRender('Write to lueduar15@gmail.com', { lang: 'en' });
    expect(getContactBtns()[0].textContent).toContain('Email');
  });

  it('PBT: the number is matched whatever separators the model chooses', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(' ', '-', '.', ''), { minLength: 3, maxLength: 3 }),
        fc.constantFrom('+58 ', '+58', '58 ', ''),
        async (seps, prefix) => {
          const number = `${prefix}424${seps[0]}709${seps[1]}2980${seps[2]}`;
          await sendAndRender(`Su WhatsApp es ${number}.`, { lang: 'es' });

          const hrefs = Array.from(getContactBtns()).map(b => b.getAttribute('href'));
          expect(hrefs).toContain('https://wa.me/584247092980');
          vi.restoreAllMocks();
        }
      ),
      { numRuns: 25 }
    );
  }, 30000);

  it('PBT: text without either channel never grows a button', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 120 }), async (raw) => {
        const answer = raw.replace(/\d/g, 'x').replace(/@/g, ' at ');
        await sendAndRender(answer);
        expect(document.querySelector('.cw-contact-actions')).toBeNull();
        vi.restoreAllMocks();
      }),
      { numRuns: 25 }
    );
  }, 30000);
});

describe('Chat Widget — verified source chips', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders deduplicated localized source chips under real answers in EN and ES', async () => {
    await sendAndRender('Cronix handled 251 appointments.', {
      lang:    'en',
      sources: ['LuisRomero_CV_ATS_EN.md', 'cronix-stats.json', 'LuisRomero_CV_ATS_ES.md'],
    });

    const enChips = Array.from(document.querySelectorAll('.cw-msg-sources .cw-source-chip'))
      .map(el => el.textContent);
    expect(enChips).toEqual(['Resume', 'Cronix Metrics']);

    vi.restoreAllMocks();
    await sendAndRender('Luis trabaja de forma remota.', {
      lang:    'es',
      sources: ['profile-overview', 'profile-availability', 'profile-stories', 'custom-doc'],
    });

    const esChips = Array.from(document.querySelectorAll('.cw-msg-sources .cw-source-chip'));
    expect(esChips.map(el => el.textContent)).toEqual(['Perfil profesional', 'Disponibilidad', 'Casos y decisiones', 'custom-doc']);
    expect(esChips[0].getAttribute('data-source')).toBe('profile-overview');
  });

  it('omits source chips when sources is empty or on errors', async () => {
    await sendAndRender('No tengo suficiente contexto para responder eso.', { lang: 'es', sources: [] });
    expect(document.querySelector('.cw-msg-sources')).toBeNull();

    vi.restoreAllMocks();
    await sendAndRender('irrelevant', { ok: false, sources: ['cronix-stats.json'], waitMs: 3600 });
    expect(document.querySelector('.cw-msg-sources')).toBeNull();
  });
});

// ─── Keyboard, timeout, validation and session ───────────────────────────────

const getUserMessages  = () => document.querySelectorAll('.cw-msg--user .cw-msg-bubble');
const getErrorMessages = () => document.querySelectorAll('.cw-msg--error .cw-msg-bubble');
const getTyping        = () => document.querySelector('.cw-typing');

const okResponse = () => Promise.resolve({
  ok: true, status: 200,
  json: () => Promise.resolve({ answer: 'Mock answer', sources: [] }),
});

/** Fake timers, so no pending widget timer outlives the test that created it. */
function useIsolatedTimers() {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
}

describe('Chat Widget — keyboard send', () => {
  useIsolatedTimers();

  function typeAndPressEnter(value, { shiftKey = false } = {}) {
    loadWidget('en');
    clickBubble();
    getInput().value = value;
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true });
    getInput().dispatchEvent(event);
    return event;
  }

  it('Enter sends the input content once', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(okResponse);

    const event = typeAndPressEnter('Sent with Enter');
    await vi.advanceTimersByTimeAsync(0);

    expect(event.defaultPrevented).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ message: 'Sent with Enter', lang: 'en' });
    expect(Array.from(getUserMessages(), m => m.textContent)).toEqual(['Sent with Enter']);
    expect(getInput().value).toBe('');
    expect(isSuggestionsVisible()).toBe(false);
  });

  it('Shift+Enter does not send and leaves the newline to the browser', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(okResponse);

    const event = typeAndPressEnter('Still typing', { shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(event.defaultPrevented).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getUserMessages()).toHaveLength(0);
    expect(getInput().value).toBe('Still typing');
    expect(isSuggestionsVisible()).toBe(true);
  });
});

describe('Chat Widget — request timeout — Req 5.2', () => {
  useIsolatedTimers();

  // Mirrors CONFIG.requestTimeoutMs, private to the IIFE
  const TIMEOUT_MS = 20000;

  it('aborts at the timeout and shows the connection error without retrying', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const signals = [];
    // Never answers: only the widget's own AbortController can settle it
    vi.spyOn(global, 'fetch').mockImplementation((_url, { signal, body }) => new Promise((_, reject) => {
      if (isReport({ body })) return;
      signals.push(signal);
      signal.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      });
    }));

    loadWidget('en');
    clickBubble();
    getInput().value = 'Slow question';
    getSendBtn().click();

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    expect(getErrorMessages()).toHaveLength(0);
    expect(getTyping()).not.toBeNull();
    expect(getInput().disabled).toBe(true);
    expect(getSendBtn().disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0].aborted).toBe(true);
    expect(Array.from(getErrorMessages(), m => m.textContent)).toEqual([
      "I couldn't reach the agent — it looks like the connection dropped. Check your network and send the question again.",
    ]);
    expect(getTyping()).toBeNull();
    expect(getInput().disabled).toBe(false);
    expect(getSendBtn().disabled).toBe(false);
    expect(consoleError).toHaveBeenCalledWith('[chat-widget] Request error:', 'timeout');

    // The server may still be working on it: a resend would spend quota twice
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(signals).toHaveLength(1);
  });
});

describe('Chat Widget — rejected request — Req 5.5', () => {
  useIsolatedTimers();

  const INVALID_COPY = 'Invalid message. Please keep it under 1000 characters.';

  // The Edge Function answers 422 for the message and 400 only for the session token
  it.each([
    [422, { error: 'invalid_message', max_length: 1000 }, INVALID_COPY],
    [400, { error: 'invalid_session_token' }, 'Sorry, the agent is currently unavailable. You can reach me at lueduar15@gmail.com'],
  ])('HTTP %i shows its own message without retrying', async (status, body, copy) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: false, status, json: () => Promise.resolve(body) })
      .mockImplementation(okResponse);

    loadWidget('en');
    clickBubble();
    getInput().value = 'Rejected question';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(5000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Array.from(getErrorMessages(), m => m.textContent)).toEqual([copy]);
    expect(Array.from(getUserMessages(), m => m.textContent)).toEqual(['Rejected question']);
    expect(getTyping()).toBeNull();
    expect(getInput().disabled).toBe(false);
    expect(getSendBtn().disabled).toBe(false);
    expect(consoleError).toHaveBeenCalledWith('[chat-widget] Validation error:', body);

    // The widget is not left in a loading state: the next question goes out
    getInput().value = 'Next question';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a message over 1000 characters before any request', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(okResponse);
    const tooLong = 'a'.repeat(1001);

    loadWidget('en');
    clickBubble();
    getInput().value = tooLong;
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(Array.from(getErrorMessages(), m => m.textContent)).toEqual([INVALID_COPY]);
    expect(getUserMessages()).toHaveLength(0);
    expect(getTyping()).toBeNull();
    // The text stays put so the visitor can shorten it
    expect(getInput().value).toBe(tooLong);
    expect(getInput().disabled).toBe(false);
    expect(getSendBtn().disabled).toBe(false);
    expect(isSuggestionsVisible()).toBe(true);

    getInput().value = 'a'.repeat(1000);
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Chat Widget — session token — Req 9.2, 9.3', () => {
  useIsolatedTimers();

  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  /** Loads with a pre-stored token, sends once, returns the header that went out. */
  async function headerSentWith(storedToken) {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(okResponse);
    loadWidget('en', undefined, { storedToken });
    clickBubble();
    getInput().value = 'Who is Luis?';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return fetchMock.mock.calls[0][1].headers['X-Session-Token'];
  }

  it('reuses a stored UUID v4', async () => {
    const stored = '3f2b8c1a-9d4e-4f6a-b7c2-5e8d1a0f9b34';

    expect(await headerSentWith(stored)).toBe(stored);
    expect(sessionStorage.getItem('cw_session_token')).toBe(stored);
  });

  it.each([
    ['garbage', 'not-a-uuid'],
    ['a v1 UUID', '3f2b8c1a-9d4e-1f6a-b7c2-5e8d1a0f9b34'],
  ])('replaces %s with a fresh UUID v4', async (_label, stored) => {
    const sent = await headerSentWith(stored);

    expect(sent).toMatch(UUID_V4);
    expect(sent).not.toBe(stored);
    expect(sessionStorage.getItem('cw_session_token')).toBe(sent);
  });
});

// ─── Failure reports — chat-observability spec S10 ────────────────────────────

describe('Chat Widget — failure reports', () => {
  useIsolatedTimers();

  const NETWORK_COPY = "I couldn't reach the agent — it looks like the connection dropped. Check your network and send the question again.";
  // By session: widgets from earlier tests still listen on the shared window.
  const reportsIn = (mock) => mock.mock.calls.filter(([, init]) => 'report' in JSON.parse(init.body)
    && init.headers['X-Session-Token'] === sessionStorage.getItem('cw_session_token'));
  const reportedKinds = (mock) => reportsIn(mock).map(([, init]) => JSON.parse(init.body).report);
  const accepted = { ok: true, status: 204 };

  /** Answers every question with `impl`; reports get `reportImpl`. */
  function mockFetch(impl, reportImpl = () => Promise.resolve(accepted)) {
    return vi.spyOn(global, 'fetch').mockImplementation((url, init) =>
      'report' in JSON.parse(init.body) ? reportImpl(url, init) : impl(url, init));
  }

  async function sendQuestion(text = 'private question') {
    getInput().value = text;
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(30000);
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    loadWidget('en');
    clickBubble();
  });

  it.each([
    ['timeout', (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })],
    ['network', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['http_error', () => Promise.resolve({ ok: false, status: 503 })],
    ['bad_response', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.reject(new SyntaxError('Unexpected token')) })],
    ['bad_response', () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })],
  ])('reports %s once per message, with the question', async (kind, impl) => {
    const fetchMock = mockFetch(impl);
    await sendQuestion();

    expect(reportsIn(fetchMock)).toHaveLength(1);
    const [url, init] = reportsIn(fetchMock)[0];
    expect(url).toBe('https://mock.supabase.co/functions/v1/chat');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Session-Token']).toBe(sessionStorage.getItem('cw_session_token'));
    expect(JSON.parse(init.body)).toEqual({ report: kind, message: 'private question' });
  });

  it.each([
    ['an answer', okResponse],
    ['a rate limit', () => Promise.resolve({ ok: false, status: 429, json: async () => ({ retry_after: 1 }) })],
    ['a rejected message', () => Promise.resolve({ ok: false, status: 422, json: async () => ({}) })],
    ['a failure that a retry fixes', (() => {
      let calls = 0;
      return () => (calls++ ? okResponse() : Promise.reject(new TypeError('Failed to fetch')));
    })()],
  ])('reports nothing for %s', async (_label, impl) => {
    const fetchMock = mockFetch(impl);
    await sendQuestion();

    expect(reportsIn(fetchMock)).toHaveLength(0);
  });

  it.each([
    ['hangs', () => new Promise(() => {})],
    ['rejects', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['throws', () => { throw new Error('blocked'); }],
    ['is refused', () => Promise.resolve({ ok: false, status: 429 })],
  ])('shows the same error at once when the report %s', async (_label, reportImpl) => {
    const fetchMock = mockFetch(() => Promise.reject(new TypeError('Failed to fetch')), reportImpl);
    getInput().value = 'private question';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(3000);

    expect(Array.from(getErrorMessages(), m => m.textContent)).toEqual([NETWORK_COPY]);
    expect(getInput().disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(120000);
    expect(reportsIn(fetchMock)).toHaveLength(1);
  });

  it('holds the report while offline and sends it once when the connection returns', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchMock = mockFetch(() => Promise.reject(new TypeError('Failed to fetch')),
      () => Promise.reject(new TypeError('still down')));
    await sendQuestion();
    expect(reportsIn(fetchMock)).toHaveLength(0);

    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60000);

    expect(reportedKinds(fetchMock)).toEqual(['network']);
  });

  it('sends a report that could not leave after the next answer', async () => {
    let down = true;
    const fetchMock = mockFetch(
      () => (down ? Promise.reject(new TypeError('Failed to fetch')) : okResponse()),
      () => (down ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(accepted)));
    await sendQuestion();
    down = false;
    await sendQuestion('second question');
    await sendQuestion('third question');

    expect(reportedKinds(fetchMock)).toEqual(['network', 'network']);
    expect(reportsIn(fetchMock).map(([, init]) => JSON.parse(init.body).message))
      .toEqual(['private question', 'private question']);
  });
});

// ─── Privacy notice — chat-observability spec S13 ─────────────────────────────

describe('Chat Widget — privacy notice', () => {
  useIsolatedTimers();

  it.each([
    ['en', "Questions are stored for up to 90 days to improve this assistant. Please don't share sensitive data."],
    ['es', 'Las preguntas se guardan hasta 90 días para mejorar este asistente. No compartas datos sensibles.'],
  ])('is visible next to the input before the first question (%s)', (lang, copy) => {
    loadWidget(lang);
    clickBubble();

    const notice = document.querySelector('.cw-privacy');
    expect(notice?.textContent).toBe(copy);
    expect(notice.previousElementSibling.classList.contains('cw-input-area')).toBe(true);
    expect(getPanel().lastElementChild).toBe(notice);
  });
});

describe('Chat Widget — conversation history', () => {
  useIsolatedTimers();
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    loadWidget('en');
    clickBubble();
  });

  const reply = (answer, extra = {}) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ answer, sources: [], ...extra }) });
  // By session: widgets from earlier tests still listen on the shared window.
  const bodies = (mock) => questionCalls(mock)
    .filter(([, init]) => init.headers['X-Session-Token'] === sessionStorage.getItem('cw_session_token'))
    .map(([, init]) => JSON.parse(init.body));

  async function send(text) {
    getInput().value = text;
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(5000);
  }

  it('sends no history until a turn is complete, then the previous turns only', async () => {
    let n = 0;
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(() => reply(`a${++n}`));
    await send('q1');
    await send('q2');
    expect(bodies(fetchMock)).toEqual([
      { message: 'q1', lang: 'en' },
      { message: 'q2', lang: 'en', history: [{ question: 'q1', answer: 'a1' }] },
    ]);
  });

  it('keeps the last 3 turns, with each answer cut to 600 characters', async () => {
    let n = 0;
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(() => reply(`${++n}`.repeat(700)));
    for (const text of ['q1', 'q2', 'q3', 'q4', 'q5']) await send(text);
    const { history } = bodies(fetchMock).at(-1);
    expect(history.map(turn => turn.question)).toEqual(['q2', 'q3', 'q4']);
    expect(history.map(turn => turn.answer)).toEqual(['2', '3', '4'].map(d => d.repeat(600)));
  });

  it('leaves out failed turns and repeats the same body on automatic retries', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation((_url, init) => {
      const body = JSON.parse(init.body);
      if (body.message === 'q2') return Promise.reject(new TypeError('Failed to fetch'));
      return reply(`answer to ${body.message}`);
    });
    for (const text of ['q1', 'q2', 'q3']) await send(text);
    const history = [{ question: 'q1', answer: 'answer to q1' }];
    const sent = bodies(fetchMock);
    expect(sent.filter(b => b.message === 'q2')).toEqual(Array(3).fill({ message: 'q2', lang: 'en', history }));
    expect(sent.at(-1)).toEqual({ message: 'q3', lang: 'en', history });
    const reports = fetchMock.mock.calls.filter(([, init]) => isReport(init));
    expect(reports.map(([, init]) => JSON.parse(init.body))).toContainEqual({ report: 'network', message: 'q2' });
  });

  it('the provider retry button sends what the first attempt sent', async () => {
    let n = 0;
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(() =>
      reply(`a${++n}`, n === 2 ? { providerRetryAfterSeconds: 2 } : {}));
    await send('q1');
    getInput().value = 'q2';
    getSendBtn().click();
    await vi.advanceTimersByTimeAsync(5000);
    document.querySelector('.cw-provider-retry').click();
    await vi.advanceTimersByTimeAsync(100);
    const [, first, retried] = bodies(fetchMock);
    expect(retried).toEqual(first);
    expect(retried.history).toEqual([{ question: 'q1', answer: 'a1' }]);
    // The next question remembers the real answer, not the busy message before it.
    await vi.advanceTimersByTimeAsync(5000);
    await send('q3');
    expect(bodies(fetchMock).at(-1).history).toEqual(
      [{ question: 'q1', answer: 'a1' }, { question: 'q2', answer: 'a3' }]);
  });
});

// ─── Custom avatar launcher & rotating recruiter callout ─────────────────────

describe('Chat Widget — avatar launcher & rotating callout', () => {
  useIsolatedTimers();

  it('renders the cutout avatar in the launcher and profile portrait in the header using the script path', () => {
    loadWidget('en');
    const launcherImg = document.querySelector('.cw-bubble-avatar');
    const headerImg   = document.querySelector('.cw-header-avatar-img');

    expect(launcherImg?.getAttribute('src')).toBe('assets/images/chat-assistant.webp');
    expect(launcherImg?.getAttribute('alt')).toBe('Luis Romero AI assistant');
    expect(headerImg?.getAttribute('src')).toBe('assets/images/profile-without-bg.png');
    expect(document.querySelector('.cw-bubble-icon--close')).toBeTruthy();
  });

  it('resolves the relative avatar path from a nested /spanish/ script tag', () => {
    document.body.innerHTML = '';
    const script = document.createElement('script');
    script.src = '../assets/js/chat-widget.js';
    document.head.appendChild(script);
    try {
      document.documentElement.lang = 'es';
      sessionStorage.clear();
      window.__CHAT_ENDPOINT__ = 'https://mock.supabase.co/functions/v1/chat';
      runInThisContext(WIDGET_SRC, { filename: WIDGET_URL });

      const launcherImg = document.querySelector('.cw-bubble-avatar');
      const headerImg   = document.querySelector('.cw-header-avatar-img');
      expect(launcherImg?.getAttribute('src')).toBe('../assets/images/chat-assistant.webp');
      expect(headerImg?.getAttribute('src')).toBe('../assets/images/profile-without-bg.png');
      expect(launcherImg?.getAttribute('alt')).toBe('Asistente IA de Luis Romero');
    } finally {
      script.remove();
    }
  });

  it('rotates recruiter-focused callouts in both languages and opens the panel on click', async () => {
    loadWidget('es');
    const callout     = document.querySelector('.cw-callout');
    const calloutText = document.querySelector('.cw-callout-text');

    expect(callout).toBeTruthy();
    const first = calloutText?.textContent;
    expect(first).toBe('¿Evaluando mi perfil? Pregúntame');

    await vi.advanceTimersByTimeAsync(4500 + 220);
    const second = calloutText?.textContent;
    expect(second).not.toBe(first);
    expect(second).toContain('IA y Backend');

    callout.click();
    expect(isPanelOpen()).toBe(true);
    expect(document.querySelector('.cw-launcher')?.classList.contains('is-open')).toBe(true);

    // Rotation pauses while the panel is open
    await vi.advanceTimersByTimeAsync(5000);
    expect(calloutText?.textContent).toBe(second);
  });

  it('switches callout text immediately without transition when reduced motion is preferred', async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    try {
      loadWidget('en');
      const calloutText = document.querySelector('.cw-callout-text');
      const first = calloutText?.textContent;
      expect(first).toBe('Hiring AI/Backend? Ask me anything');

      await vi.advanceTimersByTimeAsync(4500);
      expect(calloutText?.textContent).not.toBe(first);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
