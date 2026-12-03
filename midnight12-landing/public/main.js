// Заполните реальные ссылки перед финальной публикацией (остальное заработает автоматически).
const SITE_CONFIG = {
  botUrl: 'https://t.me/midnight12_case_bot',
  payStandardUrl: '', // Если задано — редирект на внешнюю витрину; если пусто — используется /payments/create (ЮKassa)
  payArchiveUrl: '',
  paymentsApiEnabled: true,
  supportTelegramUrl: 'https://t.me/Black_Claw14',
  yandexMetrikaId: null, // Числовой ID счётчика Яндекс.Метрики, например 12345678
};

// 1. Опциональная Яндекс.Метрика (активируется, когда указан числовой yandexMetrikaId)
function trackGoal(goalName) {
  if (!SITE_CONFIG.yandexMetrikaId || typeof window.ym !== 'function') return;
  window.ym(SITE_CONFIG.yandexMetrikaId, 'reachGoal', goalName);
}

if (Number.isInteger(SITE_CONFIG.yandexMetrikaId) && SITE_CONFIG.yandexMetrikaId > 0) {
  (function initMetrika(m, e, t, r, i) {
    m[i] = m[i] || function queue() { (m[i].a = m[i].a || []).push(arguments); };
    m[i].l = Number(new Date());
    const script = e.createElement(t);
    script.async = true;
    script.src = r;
    const first = e.getElementsByTagName(t)[0];
    first?.parentNode?.insertBefore(script, first);
  })(window, document, 'script', 'https://mc.yandex.ru/metrika/tag.js', 'ym');
  window.ym(SITE_CONFIG.yandexMetrikaId, 'init', {
    clickmap: true,
    trackLinks: true,
    accurateTrackBounce: true,
  });
}

// 2. Мобильное меню
const menuButton = document.querySelector('.menu-toggle');
const navigation = document.querySelector('#main-nav');

menuButton?.addEventListener('click', () => {
  const expanded = menuButton.getAttribute('aria-expanded') === 'true';
  menuButton.setAttribute('aria-expanded', String(!expanded));
  navigation?.classList.toggle('is-open', !expanded);
});

navigation?.querySelectorAll('a').forEach((link) => {
  link.addEventListener('click', () => {
    navigation.classList.remove('is-open');
    menuButton?.setAttribute('aria-expanded', 'false');
  });
});

// 3. Диалоговое окно (light-dismiss через closedby="any" + fallback для Safari)
const dialog = document.querySelector('#notice-dialog');
const noticeTitle = document.querySelector('#notice-title');
const noticeMessage = document.querySelector('#notice-message');
const noticeCta = document.querySelector('#notice-cta');

function openNotice({ title, message, ctaText = 'Написать в Telegram', ctaHref = SITE_CONFIG.supportTelegramUrl, checkoutTier = null }) {
  if (!dialog) return;
  if (noticeTitle) noticeTitle.textContent = title;
  if (noticeMessage) noticeMessage.textContent = message;

  let checkoutForm = dialog.querySelector('#checkout-form');
  if (checkoutForm) checkoutForm.remove();

  if (checkoutTier && SITE_CONFIG.paymentsApiEnabled) {
    checkoutForm = document.createElement('form');
    checkoutForm.id = 'checkout-form';
    checkoutForm.style.cssText = 'display:grid;gap:10px;margin:16px 0 12px;';
    checkoutForm.innerHTML = `
      <label style="font:500 11px var(--mono);letter-spacing:.08em;color:#8fa7a8;text-transform:uppercase">
        Email для чека 54-ФЗ и резервной связи
      </label>
      <input type="email" name="email" required placeholder="you@example.com"
        style="padding:12px 14px;background:#071820;border:1px solid rgba(57,222,214,.45);color:#f4f2ec;font:400 14px var(--body,sans-serif);outline:none" />
      <button type="submit" class="button button--pink button--full">Перейти к оплате в ЮKassa <span>↗</span></button>
      <p data-checkout-status style="margin:0;font-size:12px;color:#ff8fa3" hidden></p>
    `;
    const statusEl = checkoutForm.querySelector('[data-checkout-status]');
    const submitBtn = checkoutForm.querySelector('button[type="submit"]');
    checkoutForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = checkoutForm.email.value.trim();
      if (!email) return;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Создаём платёж…';
      statusEl.hidden = true;
      try {
        const res = await fetch('/payments/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tier: checkoutTier, email }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.confirmationUrl) {
          window.location.href = data.confirmationUrl;
          return;
        }
        if (res.status === 503 && data?.error === 'payments_not_configured') {
          statusEl.textContent = 'Онлайн-оплата ЮKassa сейчас на модерации — пока можно оформить доступ напрямую через Telegram @Black_Claw14 ниже.';
        } else if (data?.error === 'invalid_email') {
          statusEl.textContent = 'Проверьте корректность email — он нужен для электронного чека.';
        } else {
          statusEl.textContent = 'Не удалось создать платёж. Попробуйте ещё раз или напишите в Telegram @Black_Claw14.';
        }
        statusEl.hidden = false;
      } catch {
        statusEl.textContent = 'Ошибка соединения. Попробуйте ещё раз или напишите в Telegram @Black_Claw14.';
        statusEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = 'Перейти к оплате в ЮKassa <span>↗</span>';
      }
    });
    noticeMessage?.insertAdjacentElement('afterend', checkoutForm);
  }

  if (noticeCta) {
    noticeCta.href = ctaHref;
    noticeCta.innerHTML = `${ctaText} <span>↗</span>`;
  }
  dialog.showModal();
}

dialog?.querySelector('.notice__close')?.addEventListener('click', () => dialog.close());
dialog?.querySelector('.notice__ok')?.addEventListener('click', () => dialog.close());

if (dialog && !('closedBy' in HTMLDialogElement.prototype)) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = (
      rect.top <= event.clientY
      && event.clientY <= rect.top + rect.height
      && rect.left <= event.clientX
      && event.clientX <= rect.left + rect.width
    );
    if (!inside) dialog.close();
  });
}

// 4. Привязка CTA-кнопок к ссылкам оплаты и Telegram-бота
const ACTION_MAP = {
  'buy-standard': {
    url: SITE_CONFIG.payStandardUrl,
    tier: 'standard',
    goal: 'click_buy_standard',
    fallbackTitle: 'Оформление тарифа «Дело» (990 ₽)',
    fallbackMessage: 'Укажите email для чека и перейдите к оплате. После подтверждения вы сразу получите одноразовую ссылку в Telegram-бот (себе или в подарок).',
  },
  'buy-archive': {
    url: SITE_CONFIG.payArchiveUrl,
    tier: 'archive',
    goal: 'click_buy_archive',
    fallbackTitle: 'Подарочный пакет (1 490 ₽)',
    fallbackMessage: 'Укажите email для чека и перейдите к оплате. После подтверждения вы получите одноразовую ссылку активации и сможете оформить подарок.',
  },
  'demo-bot': {
    url: SITE_CONFIG.botUrl,
    tier: null,
    goal: 'click_demo_bot',
    fallbackTitle: 'Дело №01 в Telegram',
    fallbackMessage: 'Вы можете проверить ответ на дело №01 прямо в форме выше или открыть Telegram-бот.',
  },
};

document.querySelectorAll('[data-action]').forEach((element) => {
  const action = ACTION_MAP[element.dataset.action];
  if (!action) return;
  if (action.url) {
    element.setAttribute('href', action.url);
    element.setAttribute('target', '_blank');
    element.setAttribute('rel', 'noopener noreferrer');
    element.addEventListener('click', () => trackGoal(action.goal));
  } else {
    element.addEventListener('click', (event) => {
      event.preventDefault();
      trackGoal(action.goal);
      openNotice({
        title: action.fallbackTitle,
        message: action.fallbackMessage,
        checkoutTier: action.tier,
      });
    });
  }
});

// 5. Статус старта (открыто сразу с даты активации)
const countdown = document.querySelector('#countdown-value');
if (countdown) {
  countdown.textContent = 'Открыто · старт сразу';
}

// 6. Интерактивная проверка демо-дела №01 («Пять минут тишины»)
const demoForm = document.querySelector('#demo-form');
const demoInput = document.querySelector('#demo-answer');
const demoHintButton = document.querySelector('#demo-hint-btn');
const demoFeedback = document.querySelector('#demo-feedback');

const DEMO_HINTS = [
  'Подсказка 1/2: уточните, что означает 23:36:00 в выгрузке сервера — это последняя нота, а не начало трека.',
  'Подсказка 2/2: запись содержит полный трек без пауз, значит, нужно отступить на 5 минут 5 секунд назад от 23:36:00.',
];
let demoHintIndex = 0;

function parseDemoClock(text) {
  const match = String(text ?? '').trim().match(/^(?:в\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/iu);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3] ?? 0);
  if (h > 23 || m > 59 || s > 59) return null;
  return h * 3600 + m * 60 + s;
}

function showDemoFeedback(type, message) {
  if (!demoFeedback) return;
  demoFeedback.hidden = false;
  demoFeedback.className = `demo__feedback demo__feedback--${type}`;
  demoFeedback.textContent = message;
}

demoHintButton?.addEventListener('click', () => {
  const hint = DEMO_HINTS[Math.min(demoHintIndex, DEMO_HINTS.length - 1)];
  demoHintIndex = Math.min(demoHintIndex + 1, DEMO_HINTS.length);
  demoHintButton.textContent = demoHintIndex >= DEMO_HINTS.length
    ? 'Обе подсказки открыты (2/2)'
    : `Ещё подсказка (${demoHintIndex}/2)`;
  showDemoFeedback('hint', hint);
  trackGoal('demo_hint_click');
});

demoForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!demoInput) return;
  const seconds = parseDemoClock(demoInput.value);
  if (seconds == null) {
    demoInput.setAttribute('aria-invalid', 'true');
    showDemoFeedback('err', 'Введите время в формате чч:мм:сс, например 21:15:00.');
    return;
  }
  // 23:30:55 = 84655 сек; также принимаем округление 23:31 = 84660 сек (как в боте)
  if (seconds === 84655 || seconds === 84660) {
    demoInput.removeAttribute('aria-invalid');
    showDemoFeedback(
      'ok',
      'Верно: запись началась в 23:30:55. Значит, она была оставлена позже, чем утверждает Марк. Продолжение и следующие 11 улик ждут в Telegram-боте.',
    );
    trackGoal('demo_case01_solved');
  } else {
    demoInput.setAttribute('aria-invalid', 'true');
    showDemoFeedback(
      'err',
      'Пока не сходится. Важна не отметка 23:36:00 сама по себе, а то, что она обозначает в серверном логе.',
    );
  }
});

// 7. Воспроизведение видеотизера с учётом prefers-reduced-motion и видимости вкладки
const trailerVideo = document.querySelector('.trailer__video');
if (trailerVideo) {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const syncTrailerPlayback = () => {
    if (reduceMotion.matches || document.hidden) {
      trailerVideo.pause();
      return;
    }
    trailerVideo.play().catch(() => {});
  };
  syncTrailerPlayback();
  document.addEventListener('visibilitychange', syncTrailerPlayback);
  reduceMotion.addEventListener?.('change', syncTrailerPlayback);
}
