import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, upstream } from './http-client.mjs';

export const haServices = [
  'button.press',
  'light.turn_on', 'light.turn_off', 'light.toggle', 'switch.turn_on', 'switch.turn_off', 'switch.toggle',
  'media_player.media_play_pause', 'media_player.media_play', 'media_player.media_pause', 'media_player.play_media',
  'media_player.media_previous_track', 'media_player.media_next_track',
  'media_player.volume_up', 'media_player.volume_down', 'media_player.shuffle_set',
  'cover.open_cover', 'cover.close_cover', 'lock.lock', 'lock.unlock', 'script.turn_on', 'scene.turn_on', 'climate.set_temperature',
];
const entity = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const hexColor = /^#[a-f0-9]{6}$/i;
const musicUri = /^([a-z][a-z0-9_]*):\/\/(playlist|album|artist|track|radio|audiobook|podcast|podcast_episode)\/[a-zA-Z0-9._~%:/+-]+$/;
const validMusicUri = value => {
  const scheme = typeof value === 'string' && musicUri.exec(value)?.[1];
  return Boolean(scheme && value.length <= 180 && !['file', 'http', 'https', 'ftp', 'smb', 'rtsp'].includes(scheme));
};
const playbackToggle = 'media_player.media_play_pause';
const playing = state => state === 'playing' || state === 'buffering';
const sensitive = /^(cover|lock|script)\./;
const stateOf = result => result?.state ?? result;
const inactive = state => ['idle', 'paused', 'off', 'standby', 'on'].includes(state);

function actionFailure(path, method, code) {
  const action = path.match(/\/action\/([^/]+)\/([^/]+)\/([^/]+)$/);
  const subject = action ? action[1] + '.' + action[2] + ' on ' + action[3]
    : path.includes('/music-exclusive/') ? 'exclusive music playback on ' + path.split('/').at(-1)
    : path.includes('/music-playback/') ? 'music playback on ' + path.split('/').at(-1)
    : path.includes('/music-library/') ? 'Music Assistant library request'
    : path.includes('/music-shuffle/') ? 'shuffle on ' + path.split('/').at(-1)
    : method === 'GET' ? 'state request' : 'device command';
  if (code === 'exclusive_stop_failed') return 'Could not stop other Music Assistant playback. The selected output was not started. Check Home Assistant logs.';
  return code === 'service_execution_failed'
    ? 'Home Assistant could not complete ' + subject + '. Check Home Assistant logs.'
    : 'Home Assistant returned HTTP 502 for ' + subject + '. Check Home Assistant logs.';
}

export function createHomeAssistant(env, demo) {
  const request = demo ? null : upstream(env.HA_URL, env.HOME_CONTROL_HA_INTEGRATION_TOKEN,
    'Home Control Permissions', {
      header: 'X-Home-Control-Token',
      logPath: true,
      readErrorCode: true,
      timeoutMs: (path, method) => path.includes('/music-exclusive/') ? 60000 : method === 'POST' && /\/(music-(playback|library|shuffle)\/|action\/media_player\/)/.test(path) ? 20000 : 4000,
      errors: {
        401: 'Home Assistant rejected the integration credential.',
        404: 'Home Assistant could not find the entity or endpoint.',
        400: 'Home Assistant rejected the requested value.',
        403: 'Home Control Permissions does not allow this entity or action.',
        409: 'The requested setting is unavailable. Refresh and try again.',
        502: actionFailure,
        504: 'Home Assistant did not confirm playback in time. Check the player state before retrying.',
      },
    });
  const demoStates = new Map([
    ['light.office', 'off'], ['light.kitchen', 'on'], ['media_player.kitchen', 'paused'],
    ['cover.garage', 'closed'], ['lock.front_door', 'locked'],
  ]);
  const stateRequests = new Map();

  const movingPlayback = new Set();
  async function freshState(id, readState) {
    stateRequests.delete(id);
    return readState({ entity: id });
  }

  async function waitForInactive(id, readState) {
    const deadline = Date.now() + 6000;
    do {
      const result = await freshState(id, readState);
      if (inactive(stateOf(result))) return true;
      if (result?.stateError || ['unknown', 'unavailable'].includes(stateOf(result))) return false;
      if (Date.now() >= deadline) break;
      await delay(250);
    } while (Date.now() < deadline);
    return false;
  }

  async function playHere(target, other, readState, play, targetIsGroup = false, exclusiveBody) {
    if (exclusiveBody) {
      try {
        const result = await request('/api/home_control/v1/music-exclusive/' + target, exclusiveBody);
        if (result?.accepted === true) return result;
        if (result?.exclusive !== false) throw new HttpError(502, 'Home Assistant did not confirm exclusive playback.');
      } catch (error) {
        // Only the absent endpoint in older integrations permits legacy fallback.
        // The new broker never returns 404 after attempting a handoff.
        if (error.status !== 404) throw error;
      } finally {
        for (const id of stateRequests.keys()) if (id.startsWith('media_player.')) stateRequests.delete(id);
      }
    }
    const outputs = [...new Set([target, other].filter(Boolean))];
    if (outputs.some(id => movingPlayback.has(id))) {
      throw new HttpError(409, 'Playback is already switching outputs. Try again.');
    }
    outputs.forEach(id => movingPlayback.add(id));
    try {
      if (other && other !== target) {
        const result = await freshState(other, readState);
        if (result?.stateError || stateOf(result) === 'unknown') {
          throw new HttpError(409, 'Could not check the other output (' + other + '). ' + (result?.stateError ?? 'Its state is unknown.'));
        }
        if (playing(stateOf(result))) {
          // An already active group owns playback on its reported members.
          // Do not pause a member of the group we are about to command.
          const selected = targetIsGroup ? await freshState(target, readState) : null;
          if (!(targetIsGroup && playing(stateOf(selected)) && selected?.media?.group_members?.includes(other))) {
            const controls = result?.media?.controls;
            const service = !controls || controls.includes('media_pause') ? 'media_pause' : 'media_stop';
            let commandError;
            try {
              try {
                await request('/api/home_control/v1/action/media_player/' + service + '/' + other, {});
              } catch (error) {
                // Existing installations may only have granted Stop. Keep the exact
                // existing authorization in that case; never bypass a denied service.
                if (service === 'media_pause' && error.status === 403) {
                  await request('/api/home_control/v1/action/media_player/media_stop/' + other, {});
                } else throw error;
              }
            } catch (error) {
              if (error.status === 403) throw new HttpError(403, 'Allow media_player.media_pause or media_player.media_stop on ' + other + ' to move playback.');
              if (![502, 504].includes(error.status)) throw error;
              commandError = error;
            }
            if (!await waitForInactive(other, readState)) {
              throw commandError ?? new HttpError(409, 'The other output (' + other + ') is still active or its state could not be confirmed. Playback was not switched.');
            }
          }
        }
      }
      return await play();
    } finally {
      outputs.forEach(id => {
        stateRequests.delete(id);
        movingPlayback.delete(id);
      });
    }
  }

  return {
    validCard: card => !card.display && (!card.entity || entity.test(card.entity))
      && (card.kind !== 'music' || card.entity?.startsWith('media_player.'))
      && (card.wholeHouseEntity === undefined || (card.kind === 'music'
        && typeof card.wholeHouseEntity === 'string' && entity.test(card.wholeHouseEntity)
        && card.wholeHouseEntity.startsWith('media_player.') && card.wholeHouseEntity !== card.entity)),
    validAction(card, action) {
      const target = action.target ?? card.entity;
      if (card.wholeHouseEntity && (action.target !== undefined || (typeof action.service !== 'string' || !action.service.startsWith('media_player.')))) return false;
      const favorite = action.service === 'media_player.play_media';
      if (favorite) {
        if (!validMusicUri(action.mediaUri)
          || card.kind !== 'music' || target !== card.entity
          || (action.preRoll !== undefined && typeof action.preRoll !== 'boolean')) return false;
      } else if ('mediaUri' in action || 'preRoll' in action) return false;
      return !('command' in action) && !('layout' in action) && haServices.includes(action.service)
        && typeof target === 'string' && entity.test(target)
        && (action.service === 'climate.set_temperature' ? action.input === 'temperature'
          : action.input === undefined || (['color', 'white', 'brightness'].includes(action.input) && action.service === 'light.turn_on'))
        && target.startsWith(action.service.split('.')[0] + '.');
    },
    privateCard: card => sensitive.test(card.entity ?? ''),
    sensitive: action => sensitive.test(action.service),
    async state({ entity: id }) {
      if (!id) return null;
      if (demo) return demoStates.get(id) ?? 'ready';
      if (!request) return 'unavailable';
      const cached = stateRequests.get(id);
      if (cached && Date.now() < cached.expires) return cached.result;
      const result = request('/api/home_control/v1/state/' + id)
        .then(data => data.temperature || data.white || data.brightness || data.media ? data : data.state ?? 'unknown')
        .catch(error => ({ state: 'unavailable', stateError: error.status === 403
          ? 'State read permission is missing in Home Control Permissions.' : error.message }));
      stateRequests.set(id, { expires: Date.now() + 2000, result });
      return result;
    },
    actionAvailable(card, action, result) {
      if (!card.entity || (action.target ?? card.entity) !== card.entity) return true;
      const state = result?.state ?? result;
      if (card.kind === 'music' && action.service.startsWith('media_player.')) {
        const service = action.service.split('.')[1];
        if (action.service === playbackToggle) {
          return Boolean(state && !['unknown', 'unavailable'].includes(state)
            && (!result?.media || result.media.controls?.includes(playing(state) ? 'media_pause' : 'media_play')));
        }
        if (!result?.media?.controls?.includes(service)) return false;
        if (service === 'media_play' && state === 'playing') return false;
        if (service === 'media_pause' && state !== 'playing' && state !== 'buffering') return false;
        return state !== 'unavailable' && state !== 'unknown';
      }
      if (card.kind === 'lock') {
        if (action.service === 'lock.lock') return state === 'unlocked';
        if (action.service === 'lock.unlock') return state === 'locked';
      }
      if (card.kind === 'garage') {
        if (action.service === 'cover.open_cover') return state === 'closed';
        if (action.service === 'cover.close_cover') return state === 'open';
      }
      return true;
    },
    async toggleState(card, action) {
      if (action.service === 'media_player.shuffle_set') {
        const result = await this.state({ entity: action.target ?? card.entity });
        if (typeof result?.media?.shuffle !== 'boolean') return 'unknown';
        return result.media.shuffle ? 'shuffle-on' : 'shuffle-off';
      }
      if (action.service === playbackToggle) {
        const result = await this.state({ entity: action.target ?? card.entity });
        const state = result?.state ?? result;
        return !state || ['unknown', 'unavailable'].includes(state) ? 'unknown'
          : playing(state) ? 'playing' : 'not-playing';
      }
      if (!['light.toggle', 'switch.toggle'].includes(action.service)) return undefined;
      const result = await this.state({ entity: action.target ?? card.entity });
      const state = result?.state ?? result;
      return state === 'on' || state === 'off' ? state : 'unknown';
    },
    async whiteFor(card, action) {
      const state = await this.state({ entity: action.target ?? card.entity });
      return state?.white;
    },
    async brightnessFor(card, action) {
      const state = await this.state({ entity: action.target ?? card.entity });
      return state?.brightness;
    },
    async handoff(source, target, targetIsGroup = false) {
      // Use the source's live state, not a stale button label or the selected
      // member's mirrored group state. Selecting an idle/unknown source does
      // not initiate music. Only an explicit Play may move the active session.
      const sourceState = await freshState(source, this.state);
      if (!playing(stateOf(sourceState))) return { moved: false };
      const targetState = await freshState(target, this.state);
      if (!stateOf(targetState) || ['unknown', 'unavailable'].includes(stateOf(targetState))) {
        throw new HttpError(409, targetState?.stateError ?? 'The selected playback output is unavailable.');
      }
      await playHere(target, source, this.state, () =>
        request('/api/home_control/v1/action/media_player/media_play/' + target, {}), targetIsGroup, { operation: 'resume' });
      return { moved: true };
    },
    async library(target, data, other, targetIsGroup = false) {
      if (!request) throw new HttpError(503, 'Music Assistant library is unavailable.');
      if (data.operation === 'play') {
        if (!validMusicUri(data.uri)) throw new HttpError(400, 'Choose an item from the music library.');
        await playHere(target, other, this.state, () =>
          request('/api/home_control/v1/music-playback/' + target, { media_id: data.uri, library: true }), targetIsGroup,
          { operation: 'play', media_id: data.uri, library: true });
        stateRequests.delete(target);
        return { accepted: true };
      }
      return request('/api/home_control/v1/music-library/' + target, {
        kind: data.kind, query: data.query, page: data.page, favorites: data.favorites,
      });
    },
    async execute(card, action, data, other) {
      const target = action.target ?? card.entity;
      let lightColor;
      if (action.input === 'brightness') {
        if (!Number.isInteger(data.brightness) || data.brightness < 1 || data.brightness > 100) {
          throw new HttpError(400, 'Choose a brightness from 1 to 100 percent.');
        }
        lightColor = { brightness_pct: data.brightness };
      }
      if (action.input === 'white' || (action.input === 'color' && 'kelvin' in data)) {
        if ('color' in data || !Number.isSafeInteger(data.kelvin) || data.kelvin <= 0) {
          throw new HttpError(400, 'Choose a valid white temperature in Kelvin.');
        }
        lightColor = { color_temp_kelvin: data.kelvin };
      } else if (action.input === 'color') {
        if (typeof data.color !== 'string' || !hexColor.test(data.color) || data.color.length !== 7) {
          throw new HttpError(400, 'Choose a valid light color.');
        }
        lightColor = { rgb_color: data.color.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16)) };
      }
      let setpoint;
      if (action.input === 'temperature') {
        if ('low' in data || 'high' in data) {
          if (!Number.isFinite(data.low) || !Number.isFinite(data.high) || data.low >= data.high) {
            throw new HttpError(400, 'Set a heating target below the cooling target.');
          }
          setpoint = { target_temp_low: data.low, target_temp_high: data.high };
        } else {
          if (!Number.isFinite(data.temperature)) throw new HttpError(400, 'Enter a valid target temperature.');
          setpoint = { temperature: data.temperature };
        }
      }
      if (demo) {
        if (lightColor) demoStates.set(target, 'on');
        if (action.demoState) demoStates.set(target, action.demoState);
        if (['light.toggle', 'switch.toggle'].includes(action.service)) demoStates.set(target, demoStates.get(target) === 'on' ? 'off' : 'on');
        return;
      }
      if (!request) throw new HttpError(503, 'Home Control Permissions is not configured.');
      try {
        const [domain, configuredService] = action.service.split('.');
        let service = configuredService;
        if (action.service === playbackToggle) {
          stateRequests.delete(target);
          const result = await this.state({ entity: target });
          const state = stateOf(result);
          if (!state || ['unknown', 'unavailable'].includes(state)) {
            throw new HttpError(409, result?.stateError ?? 'Playback state is unavailable for ' + target + '.');
          }
          service = playing(state) ? 'media_pause' : 'media_play';
        }
        if (action.service === 'media_player.shuffle_set') {
          stateRequests.delete(target);
          const state = await this.toggleState(card, action);
          if (state === 'unknown') throw new HttpError(409, 'Shuffle state is unavailable for this player.');
          await request('/api/home_control/v1/music-shuffle/' + target, { shuffle: state === 'shuffle-off' });
        } else if (action.service === 'media_player.play_media') {
          await playHere(target, other, this.state, () => request('/api/home_control/v1/music-playback/' + target, {
            media_id: action.mediaUri, pre_roll: action.preRoll === true,
          }), target === card.wholeHouseEntity, {
            operation: 'play', media_id: action.mediaUri, pre_roll: action.preRoll === true,
          });
        } else if (domain === 'media_player' && service === 'media_play') {
          await playHere(target, other, this.state, () =>
            request('/api/home_control/v1/action/media_player/media_play/' + target, {}), target === card.wholeHouseEntity, { operation: 'resume' });
        } else if (lightColor) await request('/api/home_control/v1/light-color/' + target, lightColor);
        else if (action.input === 'temperature') {
          await request('/api/home_control/v1/climate-temperature/' + target, setpoint);
        } else await request('/api/home_control/v1/action/' + domain + '/' + service + '/' + target, {});
      } finally {
        stateRequests.delete(target);
        if (card.entity) stateRequests.delete(card.entity);
      }
    },
  };
}
