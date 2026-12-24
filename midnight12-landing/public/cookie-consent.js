(() => {
  const STORAGE_KEY = 'midnight12_cookie_consent';
  const METRIKA_ID = 114861342;
  let metrikaLoaded = false;
  // Strip the opaque reference before loading third-party analytics.
  const ref = location.hash.match(/^#prices\?visit=([0-9a-f-]{36})$/)?.[1];
  if (ref) history.replaceState(history.state, '', location.pathname + location.search + '#prices');

  function initYandexMetrika() {
    if (metrikaLoaded) return;
    metrikaLoaded = true;
    const params = new URLSearchParams(location.search);
    const campaign = (params.get('utm_campaign') || params.get('utm_source') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
    window.midnightAttribution = ref ? { visit: ref } : campaign ? { campaign: 'src_' + campaign } : {};
    if (ref) {
      fetch('/payments/visit', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visit: ref, tier: params.get("tier") }), keepalive: true,
      }).catch(() => {});
    }
    (function (m, e, t, r, i, k, a) {
      m[i] = m[i] || function () { (m[i].a = m[i].a || []).push(arguments); };
      m[i].l = 1 * new Date();
      for (let j = 0; j < document.scripts.length; j += 1) {
        if (document.scripts[j].src === r) return;
      }
      k = e.createElement(t);
      a = e.getElementsByTagName(t)[0];
      k.async = 1;
      k.src = r;
      a.parentNode.insertBefore(k, a);
    })(window, document, 'script', `https://mc.yandex.ru/metrika/tag.js?id=${METRIKA_ID}`, 'ym');

    window.ym(METRIKA_ID, 'init', {
      ssr: true,
      webvisor: true,
      clickmap: true,
      ecommerce: 'dataLayer',
      referrer: document.referrer,
      url: location.href,
      accurateTrackBounce: true,
      trackLinks: true,
    });
  }

  function getSavedConsent() {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function saveConsent(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // ignore storage errors in restricted browsing modes
    }
  }

  function renderBanner() {
    if (document.getElementById('cookie-consent-banner')) return;
    const banner = document.createElement('aside');
    banner.id = 'cookie-consent-banner';
    banner.className = 'cookie-banner';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-live', 'polite');
    banner.setAttribute('aria-label', 'Настройки файлов cookie');
    banner.innerHTML = `
      <div class="cookie-banner__body">
        <p class="cookie-banner__title">Файлы cookie и Яндекс.Метрика</p>
        <p class="cookie-banner__text">
          Мы используем файлы cookie и сервис веб-аналитики <strong>Яндекс.Метрика</strong> (включая Вебвизор) для анализа посещаемости, переходов из бота и связи заказов с источником перехода.
          Нажимая «Принять», вы даёте согласие на обработку аналитических cookie. Подробнее — в
          <a href="/privacy.html">Политике обработки персональных данных</a>
          (<a href="/docs/privacy.pdf" target="_blank" rel="noopener noreferrer">PDF</a>).
        </p>
      </div>
      <div class="cookie-banner__actions">
        <button type="button" class="button button--teal cookie-banner__accept">Принять</button>
        <button type="button" class="button button--outline cookie-banner__decline">Отклонить</button>
      </div>
    `;

    banner.querySelector('.cookie-banner__accept')?.addEventListener('click', () => {
      saveConsent('accepted');
      initYandexMetrika();
      banner.remove();
    });

    banner.querySelector('.cookie-banner__decline')?.addEventListener('click', () => {
      saveConsent('declined');
      banner.remove();
    });

    document.body.appendChild(banner);
  }

  const saved = getSavedConsent();
  if (saved === 'accepted') {
    initYandexMetrika();
  } else if (saved !== 'declined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', renderBanner, { once: true });
    } else {
      renderBanner();
    }
  }
})();
