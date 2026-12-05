/**
 * Lends app push notifications.
 *
 * Runs inside the website server (so no separate hosting is needed). Every few seconds it
 * reads new Sharetribe events through the Integration API and sends Expo push notifications
 * to the mobile app for booking updates and new messages.
 *
 * The app saves each user's Expo push tokens in profile.privateData.expoPushTokens,
 * so no database is needed.
 *
 * Turned on only when both of these are set (Heroku → Settings → Config Vars):
 *   SHARETRIBE_INTEGRATION_CLIENT_ID
 *   SHARETRIBE_INTEGRATION_CLIENT_SECRET
 * Optional:
 *   PUSH_POLL_INTERVAL_MS (default 10000)
 *
 * Note: run the website on a single web dyno, otherwise every dyno sends the same notification.
 */
const flexIntegrationSdk = require('sharetribe-flex-integration-sdk');

// Between 2 seconds and 5 minutes
const POLL_INTERVAL_MS = Math.min(Math.max(parseInt(process.env.PUSH_POLL_INTERVAL_MS || '10000', 10) || 10000, 2000), 300000);

const name = user => user?.attributes?.profile?.displayName || 'Someone';
const title = tx => `"${tx.listing?.attributes?.title || 'your item'}"`;

// Who gets notified, and what they see, for each transition
const TRANSITION_MESSAGES = {
  'transition/confirm-payment': { to: 'provider', title: 'New booking request', body: tx => `${name(tx.customer)} wants to rent ${title(tx)}. Respond soon.` },
  'transition/accept': { to: 'customer', title: 'Booking accepted 🎉', body: tx => `${name(tx.provider)} accepted your request for ${title(tx)}.` },
  'transition/operator-accept': { to: 'customer', title: 'Booking accepted 🎉', body: tx => `Your request for ${title(tx)} was accepted.` },
  'transition/decline': { to: 'customer', title: 'Request declined', body: tx => `${name(tx.provider)} declined your request for ${title(tx)}. You have not been charged.` },
  'transition/operator-decline': { to: 'customer', title: 'Request declined', body: tx => `Your request for ${title(tx)} was declined. You have not been charged.` },
  'transition/expire': { to: 'both', title: 'Request expired', body: tx => `The booking request for ${title(tx)} expired.` },
  'transition/cancel-request-by-customer': { to: 'provider', title: 'Request cancelled', body: tx => `${name(tx.customer)} cancelled their request for ${title(tx)}.` },
  'transition/cancel-by-customer': { to: 'provider', title: 'Booking cancelled', body: tx => `${name(tx.customer)} cancelled the booking for ${title(tx)}.` },
  'transition/cancel-by-provider': { to: 'customer', title: 'Booking cancelled', body: tx => `${name(tx.provider)} cancelled your booking for ${title(tx)}. You'll be refunded.` },
  'transition/cancel': { to: 'both', title: 'Booking cancelled', body: tx => `The booking for ${title(tx)} was cancelled.` },
  'transition/complete': { to: 'both', title: 'How did it go?', body: tx => `Your rental of ${title(tx)} is complete. Leave a review.` },
  'transition/review-1-by-customer': { to: 'provider', title: 'New review', body: tx => `${name(tx.customer)} reviewed you. Leave your review to see it.` },
  'transition/review-1-by-provider': { to: 'customer', title: 'New review', body: tx => `${name(tx.provider)} reviewed you. Leave your review to see it.` },
};

const tokensOf = user => {
  const t = user?.attributes?.profile?.privateData?.expoPushTokens;
  return Array.isArray(t) ? t.filter(x => typeof x === 'string' && x.startsWith('ExponentPushToken')) : [];
};

const createWorker = ({ sdk, fetchFn = fetch, log = console, interval = POLL_INTERVAL_MS }) => {
  let lastSequenceId = null;
  let stopped = false;
  let timer = null;

  const fetchTransaction = async id => {
    const res = await sdk.transactions.show({ id, include: ['customer', 'provider', 'listing'] });
    const tx = res.data.data;
    const included = res.data.included || [];
    const find = rel => {
      const ref = tx.relationships?.[rel]?.data;
      return ref && included.find(e => e.type === ref.type && e.id.uuid === ref.id.uuid);
    };
    return { ...tx, customer: find('customer'), provider: find('provider'), listing: find('listing') };
  };

  const sendPush = async (users, payload) => {
    const messages = users
      .filter(Boolean)
      .flatMap(u => tokensOf(u).map(to => ({ to, sound: 'default', ...payload })));
    if (!messages.length) return 0;
    const res = await fetchFn('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(messages),
    });
    if (!res.ok) log.error('[push] Expo push failed', res.status, await res.text());
    return messages.length;
  };

  const handleEvent = async event => {
    const { eventType, resource, resourceId } = event.attributes;

    if (eventType === 'transaction/transitioned') {
      const cfg = TRANSITION_MESSAGES[resource?.attributes?.lastTransition];
      if (!cfg) return 0;
      const tx = await fetchTransaction(resourceId);
      const recipients = cfg.to === 'both' ? [tx.customer, tx.provider] : [tx[cfg.to]];
      return sendPush(recipients, { title: cfg.title, body: cfg.body(tx), data: { transactionId: tx.id.uuid } });
    }

    if (eventType === 'message/created') {
      const txId = resource?.relationships?.transaction?.data?.id;
      const senderId = resource?.relationships?.sender?.data?.id?.uuid;
      if (!txId) return 0;
      const tx = await fetchTransaction(txId);
      const sender = [tx.customer, tx.provider].find(u => u?.id?.uuid === senderId);
      const recipient = [tx.customer, tx.provider].find(u => u && u.id.uuid !== senderId);
      const content = resource?.attributes?.content || '';
      return sendPush([recipient], {
        title: `${name(sender)} · ${tx.listing?.attributes?.title || 'Lends'}`,
        body: content.length > 140 ? `${content.slice(0, 137)}…` : content,
        data: { transactionId: tx.id.uuid },
      });
    }
    return 0;
  };

  const schedule = ms => {
    if (!stopped) timer = setTimeout(pollOnce, ms);
  };

  const pollOnce = async () => {
    try {
      const params = lastSequenceId
        ? { startAfterSequenceId: lastSequenceId }
        : { createdAtStart: new Date(Date.now() - 60 * 1000) }; // after a restart: only recent events
      const res = await sdk.events.query({ ...params, eventTypes: 'transaction/transitioned,message/created' });
      const events = res.data.data || [];
      for (const event of events) {
        try {
          await handleEvent(event);
        } catch (e) {
          log.error('[push] Failed to handle event', event.attributes.sequenceId, e?.message || e);
        }
        lastSequenceId = event.attributes.sequenceId;
      }
      if (!lastSequenceId) {
        // Nothing new yet: remember the latest event (of any type) so nothing is skipped later
        const latest = await sdk.events.query({ createdAtStart: new Date(Date.now() - 24 * 60 * 60 * 1000) });
        const all = latest.data.data || [];
        if (all.length) lastSequenceId = all[all.length - 1].attributes.sequenceId;
      }
      // A full page means more events are waiting: poll again right away
      schedule(events.length >= 100 ? 0 : interval);
    } catch (e) {
      log.error('[push] Polling failed', e?.status, e?.data?.errors?.[0]?.title || e?.message || e);
      schedule(interval * 3);
    }
  };

  return {
    start: () => {
      stopped = false;
      pollOnce();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    // exposed for tests
    pollOnce,
    handleEvent,
  };
};

/**
 * Start the worker if the Integration API credentials are set. Safe to call when they aren't.
 */
const start = () => {
  const clientId = process.env.SHARETRIBE_INTEGRATION_CLIENT_ID;
  const clientSecret = process.env.SHARETRIBE_INTEGRATION_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.log('[push] App push notifications are off (Integration API credentials not set).');
    return null;
  }
  const sdk = flexIntegrationSdk.createInstance({ clientId, clientSecret });
  const worker = createWorker({ sdk });
  worker.start();
  console.log('[push] App push notifications worker started.');
  return worker;
};

module.exports = { start, createWorker, TRANSITION_MESSAGES };
