// Заполните реальные ссылки перед финальной публикацией (остальное заработает автоматически).
const SITE_CONFIG = {
  botUrl: 'https://t.me/midnight12_case_bot',
  payStandardUrl: '', // Если задано — редирект на внешнюю витрину; если пусто — используется /payments/create (ЮKassa)
  payArchiveUrl: '',
  paymentsApiEnabled: true,
  supportTelegramUrl: 'https://t.me/Black_Claw14',
  yandexMetrikaId: 114861342,
};

// 1. Яндекс.Метрика (счётчик инициализируется в <head> HTML; здесь отправка целей)
const GOAL_ALIASES = {
  click_buy_archive: ['click_buy_archive', 'click_buy_gift'],
  click_demo_bot: ['click_demo_bot', 'click_try_demo'],
};

function trackGoal(goalName) {
  if (!SITE_CONFIG.yandexMetrikaId || typeof window.ym !== 'function') return;
  const targets = GOAL_ALIASES[goalName] ?? [goalName];
  for (const target of targets) {
    window.ym(SITE_CONFIG.yandexMetrikaId, 'reachGoal', target);
  }
}

// Проброс UTM-источника с лендинга в ссылку Telegram-бота (?start=src_...)
(() => {
  const params = new URLSearchParams(window.location.search);
  const utm = params.get('utm_campaign') || params.get('utm_source') || '';
  const clean = utm.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  if (clean) {
    SITE_CONFIG.botUrl = `${SITE_CONFIG.botUrl}?start=src_${clean}`;
  }
})();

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
        Email для электронного чека и связи
      </label>
      <input type="email" name="email" required placeholder="you@example.com"
        style="padding:12px 14px;background:#071820;border:1px solid rgba(57,222,214,.45);color:#f4f2ec;font:400 14px var(--body,sans-serif);outline:none" />
      <label class="checkout-consent">
        <input type="checkbox" name="offerConsent" required />
        <span>Я ознакомлен(а) и принимаю условия <a href="/offer.html" target="_blank" rel="noopener noreferrer">Публичной оферты</a> (<a href="/docs/offer.pdf" target="_blank" rel="noopener noreferrer">PDF</a>), а также ознакомлен(а) с <a href="/privacy.html" target="_blank" rel="noopener noreferrer">Политикой обработки персональных данных</a> (<a href="/docs/privacy.pdf" target="_blank" rel="noopener noreferrer">PDF</a>).</span>
      </label>
      <button type="submit" class="button button--pink button--full">Перейти к оплате в ЮKassa <span>↗</span></button>
      <p data-checkout-status style="margin:0;font-size:12px;color:#ff8fa3" hidden></p>
    `;
    const statusEl = checkoutForm.querySelector('[data-checkout-status]');
    const submitBtn = checkoutForm.querySelector('button[type="submit"]');
    checkoutForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = checkoutForm.email.value.trim();
      if (!email) return;
      if (!checkoutForm.offerConsent?.checked) {
        statusEl.textContent = 'Чтобы продолжить оплату, подтвердите согласие с условиями Публичной оферты.';
        statusEl.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Создаём платёж…';
      statusEl.hidden = true;
      try {
        const res = await fetch('/payments/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...window.midnightAttribution, tier: checkoutTier, email }),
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
    fallbackTitle: 'Тариф «Дело для двоих» — 2 доступа (1 490 ₽)',
    fallbackMessage: 'Укажите email для чека и перейдите к оплате. После подтверждения вы сразу получите 2 одноразовые ссылки активации в Telegram-бот — для двоих или себе + в подарок.',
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

// Open the chosen tariff without starting a payment. Closing the form restores the price comparison.
const selectedTier = new URLSearchParams(location.search).get('tier');
if ((selectedTier === 'standard' || selectedTier === 'archive') && location.hash === '#prices') {
  const button = document.querySelector('[data-action="buy-' + selectedTier + '"]');
  if (button && !ACTION_MAP['buy-' + selectedTier].url) {
    button.click();
    const changeTier = dialog.querySelector('.notice__ok');
    changeTier.textContent = 'Изменить тариф';
    dialog.addEventListener('close', () => {
      changeTier.textContent = 'Закрыть';
      document.querySelector('#prices')?.scrollIntoView({ behavior: 'instant' });
    }, { once: true });
  }
}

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

// 8. Новогодний снегопад (Canvas) и управление праздничными анимациями
(() => {
  const canvas = document.querySelector('#xmas-snow');
  const toggleBtn = document.querySelector('#xmas-motion-toggle');
  const toggleLabel = toggleBtn?.querySelector('.xmas-motion-toggle__label');
  if (!canvas) return;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const STORAGE_KEY = 'midnight12_xmas_paused';
  const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const savedPaused = (() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  })();

  let isPaused = savedPaused === '1' || (savedPaused === null && reduceMotionQuery.matches);
  let width = 0;
  let height = 0;
  let dpr = 1;
  let flakes = [];
  let rafId = 0;
  let lastTime = 0;
  let windTarget = 0;
  let windCurrent = 0;

  const PALETTE = [
    'rgba(241, 234, 219, 0.85)',
    'rgba(241, 234, 219, 0.65)',
    'rgba(210, 245, 244, 0.78)',
    'rgba(57, 222, 214, 0.52)',
    'rgba(232, 189, 117, 0.58)',
  ];

  function createFlake(randomY = false) {
    const isCrystal = Math.random() < 0.34;
    const depth = 0.4 + Math.random() * 0.9;
    return {
      x: Math.random() * width,
      y: randomY ? Math.random() * height : -18 - Math.random() * 60,
      radius: isCrystal ? (3.5 + Math.random() * 4.5) * depth : (1.2 + Math.random() * 2.6) * depth,
      speedY: (18 + Math.random() * 32) * depth,
      swayAmp: (8 + Math.random() * 20) * depth,
      swayFreq: 0.35 + Math.random() * 0.75,
      phase: Math.random() * Math.PI * 2,
      rotation: Math.random() * Math.PI * 2,
      rotSpeed: (Math.random() - 0.5) * 0.9,
      alpha: 0.32 + Math.random() * 0.55,
      color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
      isCrystal,
      depth,
    };
  }

  function resize() {
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const targetCount = Math.max(36, Math.min(95, Math.round((width * height) / 16500)));
    if (flakes.length < targetCount) {
      while (flakes.length < targetCount) flakes.push(createFlake(true));
    } else if (flakes.length > targetCount) {
      flakes.length = targetCount;
    }
  }

  function drawCrystal(x, y, r, rot, color, alpha) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = Math.max(0.8, r * 0.14);
    ctx.lineCap = 'round';

    for (let i = 0; i < 6; i += 1) {
      ctx.rotate(Math.PI / 3);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -r);
      ctx.moveTo(0, -r * 0.58);
      ctx.lineTo(r * 0.24, -r * 0.78);
      ctx.moveTo(0, -r * 0.58);
      ctx.lineTo(-r * 0.24, -r * 0.78);
      ctx.stroke();
    }
    ctx.restore();
  }

  function tick(now) {
    if (isPaused || document.hidden) {
      rafId = 0;
      return;
    }
    const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.05) : 0.016;
    lastTime = now;
    const t = now * 0.001;

    windCurrent += (windTarget - windCurrent) * Math.min(1, dt * 2.5);
    ctx.clearRect(0, 0, width, height);

    for (let i = 0; i < flakes.length; i += 1) {
      const f = flakes[i];
      f.y += f.speedY * dt;
      f.x += (Math.sin(t * f.swayFreq + f.phase) * f.swayAmp + windCurrent * f.depth) * dt;
      f.rotation += f.rotSpeed * dt;

      if (f.y > height + 24) {
        flakes[i] = createFlake(false);
        continue;
      }
      if (f.x < -24) f.x = width + 20;
      if (f.x > width + 24) f.x = -20;

      if (f.isCrystal) {
        drawCrystal(f.x, f.y, f.radius, f.rotation, f.color, f.alpha);
      } else {
        ctx.save();
        ctx.globalAlpha = f.alpha;
        ctx.fillStyle = f.color;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    rafId = window.requestAnimationFrame(tick);
  }

  function syncUi() {
    document.documentElement.classList.toggle('xmas-paused', isPaused);
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-label', isPaused ? 'Включить новогодние анимации' : 'Пауза новогодних анимаций');
    }
    if (toggleLabel) {
      toggleLabel.textContent = isPaused ? 'Включить снег' : 'Пауза снега';
    }
    if (isPaused) {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      ctx.clearRect(0, 0, width, height);
    } else if (!document.hidden && !rafId) {
      lastTime = 0;
      rafId = window.requestAnimationFrame(tick);
    }
  }

  toggleBtn?.addEventListener('click', () => {
    isPaused = !isPaused;
    try {
      window.localStorage.setItem(STORAGE_KEY, isPaused ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    syncUi();
  });

  window.addEventListener('pointermove', (event) => {
    if (!width) return;
    const norm = (event.clientX / width) - 0.5;
    windTarget = norm * 26;
  }, { passive: true });

  window.addEventListener('resize', resize, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !isPaused && !rafId) {
      lastTime = 0;
      rafId = window.requestAnimationFrame(tick);
    }
  });
  reduceMotionQuery.addEventListener?.('change', (event) => {
    if (savedPaused === null) {
      isPaused = event.matches;
      syncUi();
    }
  });

  resize();
  syncUi();
})();
