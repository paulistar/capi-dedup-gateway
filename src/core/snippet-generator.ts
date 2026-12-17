export interface BuildSnippetInput {
  pixelId: string;
  mode: 'SITE' | 'GTM';
  gtmContainerId?: string;
  capiEndpointUrl: string;
}

function serializeForScriptTag(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeHtmlCommentText(value: string): string {
  return value.replace(/--!?>|[<>]/g, '');
}

/**
 * Generates a browser tracking snippet with Google Consent Mode v2 (denied by default)
 * and dual-channel Meta Pixel + CAPI event_id deduplication.
 */
export function buildConsentSnippet(input: BuildSnippetInput): string {
  const safePixelId = serializeForScriptTag(input.pixelId);
  const safeCapiUrl = serializeForScriptTag(input.capiEndpointUrl);
  const safeGtmId = serializeForScriptTag(input.gtmContainerId ?? 'GTM-XXXXXXX');
  const safeCommentPixelId = sanitizeHtmlCommentText(input.pixelId);

  const gtmLoaderBlock =
    input.mode === 'GTM'
      ? `
<!-- Google Tag Manager (Consent Mode v2 initialized first) -->
<script>
(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer',${safeGtmId});
</script>`
      : '';

  return `<!-- CAPI Dedup Gateway + Google Consent Mode v2 (LGPD/GDPR) | Pixel: ${safeCommentPixelId} -->
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('consent', 'default', {
    ad_storage: 'denied',
    analytics_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    wait_for_update: 500
  });
</script>${gtmLoaderBlock}
<script>
  !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
  n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
  n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
  t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
  document,'script','https://connect.facebook.net/en_US/fbevents.js');

  fbq('consent', 'revoke');
  fbq('init', ${safePixelId});

  window.capiGatewayConsentGranted = false;

  window.capiGatewayGrantConsent = function() {
    window.capiGatewayConsentGranted = true;
    gtag('consent', 'update', {
      ad_storage: 'granted',
      analytics_storage: 'granted',
      ad_user_data: 'granted',
      ad_personalization: 'granted'
    });
    fbq('consent', 'grant');
    window.capiGatewayTrackEvent('PageView');
  };

  window.capiGatewayTrackEvent = function(eventName, customData, userData) {
    if (!window.capiGatewayConsentGranted) {
      return null;
    }
    var eventId = 'evt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    fbq('track', eventName, customData || {}, { eventID: eventId });
    fetch(${safeCapiUrl}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        pixelId: ${safePixelId},
        consentGranted: true,
        eventName: eventName,
        eventId: eventId,
        actionSource: 'website',
        eventTime: Math.floor(Date.now() / 1000),
        eventSourceUrl: window.location.href,
        userData: userData || {},
        customData: customData || {}
      })
    }).catch(function() {});
    return eventId;
  };
</script>`;
}
