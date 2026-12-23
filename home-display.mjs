import { HttpError, serviceUrl, upstream } from './http-client.mjs';

export const displayCommands = ['lock', 'unlock', 'select', 'auto', 'blank', 'restore', 'camera.show', 'camera.hide', 'announcement.show'];
const widgetCommands = new Set(['camera.show', 'camera.hide', 'announcement.show']);
const displayId = /^[a-z0-9][a-z0-9_-]*$/;

export function createHomeDisplay(displays = {}, env, demo) {
  const credentials = JSON.parse(env.HOME_CONTROL_DISPLAY_CREDENTIALS || '{}');
  if (!displays || typeof displays !== 'object' || Array.isArray(displays)
      || !credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw Error('Home Display targets and credentials must be keyed by display ID.');
  }
  const targets = new Map();
  const simulated = new Map();
  for (const [id, display] of Object.entries(displays)) {
    if (!displayId.test(id) || typeof display?.url !== 'string') throw Error('Invalid Home Display target ' + id);
    const label = typeof display.label === 'string' && display.label.trim() ? display.label : id;
    serviceUrl(display.url, label, true);
    const secret = Object.hasOwn(credentials, id) ? credentials[id] : {};
    if (!secret || typeof secret !== 'object' || Array.isArray(secret)
        || ['control_token', 'unlock_token'].some(key => key in secret
          && (typeof secret[key] !== 'string' || /\s/.test(secret[key])))) {
      throw Error('Invalid Home Display credential for ' + id);
    }
    const displayRequest = (token, errors) => demo || !token ? null
      : upstream(display.url, 'Bearer ' + token, label, { secure: true, errors });
    const pinnedLayouts = display.pinned_layouts ?? [];
    if (!Array.isArray(pinnedLayouts) || pinnedLayouts.some(layout =>
      typeof layout !== 'string' || !layout.trim() || layout.length > 120)) {
      throw Error('Invalid pinned Home Display layouts for ' + id);
    }
    targets.set(id, {
      label,
      pinnedLayouts: new Set(pinnedLayouts),
      control: displayRequest(secret.control_token, { 403: 'Home Display denied the action.' }),
      unlock: displayRequest(secret.unlock_token, {
        403: 'Remote unlock is disabled or the configured unlock credential is not allowed.',
        409: 'Wake Home Display before unlocking it.',
      }),
    });
    simulated.set(id, { locked: true, sleeping: false });
  }
  return {
    targets: [...targets].map(([id, { label }]) => ({ id, label })),
    validCard: card => !card.entity && targets.has(card.display),
    validAction(card, action) {
      if ('service' in action || 'target' in action || !displayCommands.includes(action.command)) return false;
      if (action.command === 'select') {
        if (typeof action.layout !== 'string' || !action.layout.trim() || action.layout.length > 120) return false;
      } else if ('layout' in action) return false;
      if (widgetCommands.has(action.command)) {
        if (typeof action.widget !== 'string' || action.widget.length > 120 || !displayId.test(action.widget)) return false;
      } else if ('widget' in action) return false;
      if (action.command === 'announcement.show') {
        if (typeof action.message !== 'string' || !action.message.trim() || action.message.length > 200) return false;
      } else if ('message' in action) return false;
      const target = targets.get(card.display);
      if (!target) return false;
      if (!demo && !target[action.command === 'unlock' ? 'unlock' : 'control']) {
        throw Error('Configure the Home Display ' + (action.command === 'unlock' ? 'unlock' : 'control')
          + ' credential for ' + card.display + '.');
      }
      return true;
    },
    privateCard: () => false,
    sensitive: action => action.command === 'unlock',
    async state(card) {
      const target = targets.get(card.display);
      if (!demo && !target.control) return null;
      const status = demo ? simulated.get(card.display)
        : await target.control('/v1/status').catch(() => null);
      if (!status) return 'unavailable';
      if (status.sleeping) return 'sleeping';
      return status.locked ? 'locked' : 'unlocked';
    },
    async execute(card, action) {
      const target = targets.get(card.display);
      if (demo) {
        const state = simulated.get(card.display);
        if (action.command === 'lock') state.locked = true;
        if (action.command === 'unlock') {
          if (state.sleeping) throw new HttpError(409, 'Wake Home Display before unlocking it.');
          state.locked = false;
        }
        if (action.command === 'blank') state.sleeping = true;
        if (action.command === 'restore') state.sleeping = false;
        return;
      }
      if (action.command === 'unlock') {
        const result = await target.unlock('/v1/unlock', {});
        if (result.locked !== false) throw new HttpError(502, 'Home Display did not confirm it unlocked.');
        return;
      }
      const body = { action: action.command };
      if (action.command === 'select') {
        body.layout = action.layout;
        if (target.pinnedLayouts.has(action.layout)) body.action = 'pin';
      }
      if (widgetCommands.has(action.command)) body.target = action.widget;
      if (action.command === 'announcement.show') {
        body.text = action.message;
        body.expires = 15;
      }
      const result = await target.control('/v1/actions', body);
      if (action.command === 'lock' && result.locked !== true) {
        throw new HttpError(502, 'Home Display did not confirm it locked.');
      }
    },
  };
}
